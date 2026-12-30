/**
 * Story worker scheduler — the single trigger layer for all background
 * book workers. Process-local, driven by REST events + thread-open. No
 * external queue, no polling, no persisted stop flag.
 *
 * Internet routes by `nonNovelSource`: chaptered sources run the chapter loop
 * (`fetchLoop` — serial per-chapter fetch + rewrite); non-chaptered sources
 * run the single-page pipeline (`runSinglePagePipeline` — one page → one
 * rewritten chapter, never split). File threads run the chaptered-file
 * dehydrate loop regardless of the flag.
 *
 * One invariant: only the thread the reader cursor points at runs. Switching
 * threads or abandoning aborts the previous thread's runner. The sole
 * exception is the internet wizard's prefetch, which fetches (never rewrites)
 * while the user is still choosing options.
 *
 * Every thread has at most one live runner (tracked in `active`). Each
 * `start*` method aborts any in-flight runner for that thread before starting
 * a fresh one; `resumeOnOpen` is idempotent (no-ops if a runner is already
 * running) because the reader pushes the cursor every poll tick.
 */
import log from "electron-log/main";
import { setProviderAgentSessionId } from "@agents/providers";
import type { DehydrateConfig, InternetNovel } from "@shared";
import {
  storyBackendService,
  storyFrontendService,
  threadIntelligenceService,
} from "@/services";
import { runDehydrateLoop } from "./pipeline1ChapteredFile/rewriter";
import { fetchInternetChapter } from "./pipeline2ChapteredInternet/internetFetch";
import { clearWallPrompt } from "./pipeline2ChapteredInternet/internetFetch/wallGate";
import { rewriteChapter } from "./pipeline2ChapteredInternet/rewriter";
import {
  runSinglePagePipeline,
  fetchSinglePage,
} from "./pipeline3NonChapteredInternet";

const logger = log.scope("StoryScheduler");

export interface StoryScheduler {
  /** File thread: kick off the dehydrate loop. Called by POST .../start —
   * after the user confirmed options (never at /ingest time). */
  startFilePipeline(threadId: string): void;
  /** Internet wizard "Fetch & Continue": fetch only, do not rewrite. Chaptered
   * sources run the chapter loop; non-chaptered sources run the single-page
   * pipeline (fetch-only still means no rewrite). */
  startInternetPrefetch(threadId: string): void;
  /** Internet thread: fetch + rewrite together (started when reader opens).
   * Chaptered sources run the chapter loop; non-chaptered sources run the
   * single-page pipeline (one page → one rewritten chapter). */
  startInternetPipeline(threadId: string): void;
  /** Abort a thread's in-flight runner (thread switch / abandon / Stop). */
  stopThread(threadId: string): void;
  /** Resolves once the thread's runner has fully settled after a stop —
   * safe to tear down its crawl sessions then. */
  whenSettled(threadId: string): Promise<void>;
  /** Resume unfinished work on open; picks the pipeline from stored config.
   * A never-started file thread (no Start → no read position) stays parked;
   * a never-started internet thread resumes fetch-only. */
  resumeOnOpen(threadId: string): void;
  /** Reader "chapter link" override: restart the fetch at chapterNumber
   * using the user's URL (extract-only, no verification). False when the
   * thread is not a chaptered internet novel. */
  submitCurrentUrl(
    threadId: string,
    chapterNumber: number,
    url: string,
  ): boolean;
  /** Re-enqueue errored chapters. Returns how many were reprocessed. */
  retryFailed(threadId: string): number;
}

class StorySchedulerImpl implements StoryScheduler {
  /** In-flight runner promises by thread — powers whenSettled. */
  private readonly runners = new Map<string, Promise<void>>();
  /** One live AbortController per thread; presence ⇒ a runner is in flight. */
  private active = new Map<string, AbortController>();

  // --- file pipeline -------------------------------------------------------

  startFilePipeline(threadId: string): void {
    this.stopThread(threadId);
    // null final ⇒ the loop hasn't reached EOF yet.
    const final = storyFrontendService.getFinalChapterNumber(threadId);
    if (final != null) {
      logger.info("startFilePipeline skipped — already at EOF", {
        threadId,
        finalChapter: final,
      });
      return;
    }
    logger.info("startFilePipeline", { threadId });
    this.run(threadId, (signal) => runDehydrateLoop(threadId, signal));
  }

  // --- internet pipeline (fetch, optionally + rewrite) ----------------------

  startInternetPrefetch(threadId: string): void {
    this.startInternet(threadId, false);
  }

  startInternetPipeline(threadId: string): void {
    this.startInternet(threadId, true);
  }

  private startInternet(threadId: string, rewrite: boolean): void {
    this.stopThread(threadId);
    const config = storyFrontendService.getParsedConfig(threadId);
    if (!config || config.novel.type !== "internet") {
      logger.warn("startInternet skipped — no internet config", {
        threadId,
        hasConfig: !!config,
      });
      return;
    }
    const novel = config.novel;
    logger.info(
      `startInternet (${rewrite ? "fetch + rewrite" : "fetch only"})`,
      {
        threadId,
      },
    );
    this.run(threadId, (signal) =>
      config.options.nonNovelSource ?
        runSinglePagePipeline(threadId, novel, signal, { rewrite })
      : this.fetchLoop(threadId, novel, config.options, signal, { rewrite }),
    );
  }

  // --- stop / resume / retry ----------------------------------------------

  stopThread(threadId: string): void {
    // Dismiss any parked wall card first — the abort below rejects the gate's
    // pending HITL request and the runner winds down normally.
    clearWallPrompt(threadId);
    const controller = this.active.get(threadId);
    if (!controller) return;
    controller.abort();
    this.active.delete(threadId);
    logger.info("thread stopped", { threadId });
  }

  /**
   * Resolves once the thread's current runner (if any) has fully settled.
   * The runner observes abort only at its next checkpoint — it may be mid-
   * iteration (a search, an agent step) for seconds after stopThread. The
   * reader-cursor teardown awaits this before deleting crawl sessions, so a
   * dying runner can't recreate a session the teardown just destroyed.
   */
  whenSettled(threadId: string): Promise<void> {
    return this.runners.get(threadId) ?? Promise.resolve();
  }

  resumeOnOpen(threadId: string): void {
    // Idempotent: the reader pushes the cursor every poll tick + on every
    // chapter nav. A runner already in flight ⇒ nothing to do (silent — this
    // is the common case on every poll, logging it would spam).
    if (this.active.has(threadId)) return;

    const config = storyFrontendService.getParsedConfig(threadId);
    if (!config) {
      logger.warn("resumeOnOpen skipped — no config", { threadId });
      return;
    }
    // "Started" = a persisted read position exists (written by the first
    // POST .../start). Without it the thread is mid-wizard: raw text may be
    // ingested / chapters prefetched, but the user hasn't confirmed options.
    // A never-started file thread must NOT run its dehydrate loop (that was
    // the auto-start-on-defaults bug); a never-started internet thread may
    // still fetch sources — prefetch spends no LLM calls and the wizard's
    // "Fetch & Continue" already kicked it.
    const started =
      storyFrontendService.getLastReadChapterNumber(threadId) != null;
    if (!started) {
      if (config.novel.type === "internet") {
        logger.info("resumeOnOpen (internet) — fetch only (no Start yet)", {
          threadId,
        });
        this.startInternetPrefetch(threadId);
      } else {
        logger.info("resumeOnOpen skipped — file thread not started yet", {
          threadId,
        });
      }
      return;
    }

    const final = storyFrontendService.getFinalChapterNumber(threadId);

    if (config.novel.type === "file") {
      const hasRaw = storyBackendService.getRawNovelText(threadId);
      const offset = storyBackendService.getConsumedOffset(threadId);
      // Only resume a file thread that has work left (no final + something to chew).
      if (final != null) {
        logger.info("resumeOnOpen (file) — already at EOF", {
          threadId,
          finalChapter: final,
        });
      } else if (hasRaw || offset > 0) {
        logger.info("resumeOnOpen (file) — resuming dehydrate loop", {
          threadId,
          hasRaw,
          offset,
        });
        this.startFilePipeline(threadId);
      } else {
        logger.info("resumeOnOpen (file) — no raw text, nothing to resume", {
          threadId,
        });
      }
      return;
    }

    // Internet: the started-gate above proved the user pressed Start, so
    // resume runs the full fetch (idempotent) + rewrite pipeline.
    const rewritten = storyBackendService.countRewrittenChapters(threadId);
    logger.info("resumeOnOpen (internet) — fetch + rewrite", {
      threadId,
      rewrittenCount: rewritten,
      atEOF: final != null,
    });
    this.startInternetPipeline(threadId);
  }

  retryFailed(threadId: string): number {
    const config = storyFrontendService.getParsedConfig(threadId);
    if (!config) {
      logger.warn("retryFailed skipped — no config", { threadId });
      return 0;
    }

    // File threads re-run the whole loop (it self-continues from offset).
    if (config.novel.type === "file") {
      logger.info("retryFailed (file) — restarting dehydrate loop", {
        threadId,
      });
      this.startFilePipeline(threadId);
      return 0;
    }

    const progress = storyFrontendService.listChapterProgress(threadId);
    const failed = progress.filter(
      (c) => c.sourceStatus === "error" || c.rewriteStatus === "error",
    );
    if (failed.length === 0) {
      logger.info("retryFailed — no errored chapters", { threadId });
      return 0;
    }

    logger.info(
      `retryFailed (${config.options.nonNovelSource ? "internet, non-chaptered" : "internet"}) — re-enqueuing`,
      {
        threadId,
        failedChapters: failed.map((c) => c.chapterNumber),
        count: failed.length,
      },
    );

    // Re-enqueue: abort the in-flight runner and start a fresh one that walks
    // errored chapters one at a time — re-fetch the source when it errored,
    // then rewrite.
    const novel = config.novel;
    const options = config.options;
    this.run(threadId, async (signal) => {
      for (const c of failed) {
        if (signal.aborted) break;
        if (c.sourceStatus === "error") {
          // Non-chaptered: the book is ONE row (chapter 1) fetched by the
          // single-page fetcher; a fresh successful fetch re-pins
          // finalChapterNumber = 1.
          if (config.options.nonNovelSource) {
            const outcome = await fetchSinglePage(novel, threadId, signal);
            if (outcome === "error") {
              logger.warn("retry re-fetch failed", {
                threadId,
                chapterNumber: c.chapterNumber,
              });
              continue;
            }
            storyBackendService.setFinalChapterNumber(threadId, 1);
          } else {
            const outcome = await fetchInternetChapter(novel, c.chapterNumber, {
              threadId,
              abortSignal: signal,
              webSearchFallback: config.options.webSearchFallback,
            });
            if (outcome === "error" || outcome === "finalChapter") {
              logger.info("retry re-fetch not recovered", {
                threadId,
                chapterNumber: c.chapterNumber,
                outcome,
              });
              continue;
            }
          }
        }
        // Rewrite errored (or source is fresh) ⇒ re-rewrite.
        await rewriteChapter(threadId, c.chapterNumber, options, signal);
      }
    });

    return failed.length;
  }

  /**
   * Reader "chapter link" override: the user pasted the URL of the chapter
   * they are reading. Kills any running pipeline, unblocks that URL's host
   * (the user vouches for it), drops stale anchors pointing elsewhere, and
   * restarts the chapter loop AT that chapter with the URL as the
   * extract-only override. Rewrite mode mirrors what Start has done
   * (rewritten rows exist ⇒ rewrite alongside fetch).
   */
  submitCurrentUrl(
    threadId: string,
    chapterNumber: number,
    url: string,
  ): boolean {
    this.stopThread(threadId);
    const config = storyFrontendService.getParsedConfig(threadId);
    if (
      !config ||
      config.novel.type !== "internet" ||
      config.options.nonNovelSource
    ) {
      logger.warn(
        "submitCurrentUrl skipped — not a chaptered internet thread",
        {
          threadId,
        },
      );
      return false;
    }
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      logger.warn("submitCurrentUrl skipped — invalid url", { threadId, url });
      return false;
    }
    storyBackendService.unblockSite(threadId, host);
    const anchors = storyBackendService.getSiteAnchors(threadId);
    if (anchors && anchors.host !== host) {
      storyBackendService.clearSiteAnchors(threadId);
    }
    const rewrite = storyBackendService.countRewrittenChapters(threadId) > 0;
    const novel = config.novel;
    const options = config.options;
    logger.info("submitCurrentUrl — restarting fetch at chapter", {
      threadId,
      chapterNumber,
      host,
      rewrite,
    });
    this.run(threadId, (signal) =>
      this.fetchLoop(threadId, novel, options, signal, {
        rewrite,
        startAt: chapterNumber,
        overrideUrl: url,
      }),
    );
    return true;
  }

  // --- internals -----------------------------------------------------------

  /**
   * Spawn a runner for a thread under a fresh AbortController. The controller
   * is removed from `active` when the runner settles (success, failure, or
   * abort). Caller MUST have already stopped any prior runner.
   */
  private run(
    threadId: string,
    runner: (signal: AbortSignal) => Promise<void>,
  ): void {
    const controller = new AbortController();
    setProviderAgentSessionId();
    this.active.set(threadId, controller);
    let done: Promise<void> = Promise.resolve();
    done = (async () => {
      try {
        await runner(controller.signal);
        logger.info("runner settled", { threadId });
      } catch (err) {
        if (!controller.signal.aborted) {
          logger.error("runner failed", { threadId, err });
        } else {
          logger.info("runner aborted", { threadId });
        }
      } finally {
        // Only delete if it's still ours — a newer start may have replaced it.
        if (this.active.get(threadId) === controller) {
          this.active.delete(threadId);
        }
        if (this.runners.get(threadId) === done) {
          this.runners.delete(threadId);
        }
      }
    })();
    this.runners.set(threadId, done);
  }

  /**
   * Fetch chapters strictly serially (one crawl tab is reused across chapters;
   * two concurrent fetchers corrupt it). With `rewrite: true`, rewrite each
   * chapter right after it fetches. Stops on final chapter, error, or abort.
   * `opts.startAt` re-anchors the loop at a chapter; `opts.overrideUrl`
   * forces the start chapter's fetch through the user's URL (the reader's
   * chapter-link override — authoritative, always re-fetches chapter `startAt`).
   */
  private async fetchLoop(
    threadId: string,
    novel: InternetNovel,
    options: DehydrateConfig["options"],
    signal: AbortSignal,
    opts: { rewrite: boolean; startAt?: number; overrideUrl?: string },
  ): Promise<void> {
    const startNum = opts.startAt ?? novel.startChapterNumber ?? 1;
    logger.info("fetchLoop start", {
      threadId,
      rewrite: opts.rewrite,
      startChapter: startNum,
      overrideUrl: opts.overrideUrl ?? null,
    });
    let n = startNum;
    // One-shot story enrichment (title + tags) once the FIRST fetched
    // chapter's source text is available. Fire-and-forget — runs alongside the
    // rest of the fetch/rewrite loop; the deterministic title from applyConfig
    // is the instant placeholder this refines.
    let enriched = false;
    while (!signal.aborted) {
      const final = storyFrontendService.getFinalChapterNumber(threadId);
      if (final != null) {
        logger.info("fetchLoop — reached EOF", {
          threadId,
          finalChapter: final,
        });
        break;
      }
      const prior = storyFrontendService.getSourceChapter(threadId, n);
      // The override chapter is authoritative — the user's URL IS chapter
      // startNum now: always re-fetch (overwrite), never skip.
      const isOverrideChapter = opts.overrideUrl != null && n === startNum;
      if (isOverrideChapter || !prior || prior.status !== "fetched") {
        const outcome = await fetchInternetChapter(novel, n, {
          threadId,
          abortSignal: signal,
          overrideUrl: isOverrideChapter ? opts.overrideUrl : undefined,
          webSearchFallback: options.webSearchFallback,
        });
        if (outcome === "finalChapter") {
          logger.info("fetchLoop — fetch reported final chapter", {
            threadId,
            atChapter: n,
          });
          break;
        }
        if (outcome === "error") {
          logger.warn("fetchLoop — fetch errored, stopping", {
            threadId,
            atChapter: n,
          });
          break;
        }
      }
      // Trigger enrichment once the first fetched chapter has source content
      // (chapter 1 normally; the configured start chapter when the crawl
      // begins mid-book — enrichment reads the first available source row).
      if (!enriched && n === startNum) {
        enriched = true;
        threadIntelligenceService
          .enrichStoryThreadFromDb(threadId)
          .catch((err) => {
            logger.warn("story enrichment failed", { threadId, err });
          });
      }
      if (opts.rewrite) {
        // Skip chapters already rewritten (idempotent resume).
        const existing = storyFrontendService.getRewrittenChapter(threadId, n);
        if (!existing || existing.status === "error") {
          await rewriteChapter(threadId, n, options, signal);
        }
      }
      n++;
    }
    if (signal.aborted) {
      logger.info("fetchLoop aborted", { threadId, lastChapter: n });
    } else {
      logger.info("fetchLoop done", { threadId, lastChapter: n });
    }
  }
}

export const storyScheduler: StoryScheduler = new StorySchedulerImpl();
