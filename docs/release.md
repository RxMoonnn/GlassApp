# Windows release checklist

Record the commit, installer SHA-256, operating system and results for every candidate. Use dedicated test profiles and consenting test contacts. A checked build alone is insufficient for a stable release.

## Before sharing a candidate

- [ ] Review the full Git history for private notes and sensitive files. Use a clean source snapshot for a new public repository if the existing history must stay private.
- [ ] Check dependency notices and redistribution requirements. Enable private vulnerability reporting and configure signing credentials outside the repository.
- [ ] Confirm a fresh checkout passes the Windows workflow. Check the version in package.json, Cargo.toml and tauri.conf.json.
- [ ] Install, upgrade and uninstall on clean Windows 10 and 11 x64 machines. Check WebView2 startup, minimum size and high DPI. Verify opt-in startup, tray restore and exit, and removal of the startup entry during uninstall.
- [ ] Link test account A, restart, reconnect after network loss and compare a chat with the phone. Check duplicate messages, equal timestamps, receipts and search.
- [ ] Verify text, edits, deletion, reactions, grouped images, voice notes and duplicate filenames. Test a moved file and an unavailable upload.
- [ ] Drop a PDF and ZIP together on the conversation and on a different sidebar row from Windows Explorer. Verify the recipient, order and contents after confirmation. Repeat via file picker and clipboard. Check one invalid file, cancel, double-click and retry after a network failure.
- [ ] Exercise groups, channels, communities, statuses, starred messages, muted chats, notifications and privacy when switching applications.
- [ ] Place and receive voice calls. Test early hangup, rejection, missing devices, mute and audio in both directions.
- [ ] Sign out while retaining history, relink A, then use a different test account B. Confirm no photo, chat, download marker or notification leaks. Test erase, blocked session cleanup and phone-side unlink.
- [ ] Upgrade a test profile from 0.4.2 and check that every chat remains and the session stays linked. Create, change and remove the password; lock during a call; restart while locked; start over after a forgotten password.
- [ ] Check release integrity, signing status and known limitations before changing a draft to public.

## Automation

The Windows workflow tests pull requests and pushes to main. A matching version tag such as `v0.5.0` also creates a draft prerelease with the NSIS installer and SHA-256 file. Publication is manual. If a candidate fails, leave the draft unpublished, fix the issue and repeat with a new candidate.
