# Microsoft Store Listing — English (en-US)

Paste into Partner Center → the Autai product → Store listings → the en-US
language. The long **Description** and **Release notes** copy are shared with
the Mac App Store and live in [`shared-description.md`](shared-description.md) —
paste the en-US blocks from there; they are not duplicated in this file.
Character counts are exact for the fenced text — recount after any edit.

## Short description (1,000 chars; only the first 270 show in some views)

```
Three modes in one app: Chat + Research, Browser Use, and Story Mode. Research the web like you would in any AI tool — quick facts, sourced answers, or Deep Research that writes full, cited reports — and the searching is free. Browser Use: the agent plans the steps and drives a real browser in a split view, handing you the wheel at CAPTCHAs, logins, and payments. Story Mode: an AI editor for web serials and fan translations that cuts the nonsense and filler so a good book is exciting to read again, then serves it in a proper reader. Underneath: 225+ AI providers, 8,000+ models, your own API keys. Host it yourself and use it from any browser — mobile layout included.
```

→ 674 characters. The first two sentences end at 226 characters, so the mode
list and the research pitch stay visible even in the 270-char truncation view.

## Search terms (7 unique terms/phrases)

```
deep research;free research tool;AI research report;ChatGPT client;Perplexity alternative;AI novel reader;self-hosted AI app
```


## runFullTrust permission

Autai is a desktop application built on Electron, packaged for the Store via the standard MSIX Desktop Bridge conversion. It is a Win32 desktop app, not a UWP app, so runFullTrust is required for the packaged executable to run at all (Electron's main/renderer processes, a native SQLite module, and a loopback-only local API server). The capability is added automatically by MSIX packaging for converted desktop apps and cannot be removed. The app runs only with the signed-in user's permissions, keeps all data in the user's own profile, and does not elevate or access other apps' or users' data.
