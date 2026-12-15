# WhatsApp Channel Text exporter

A Chrome extension that exports the **text posts** of the WhatsApp channel you have open on
WhatsApp Web to a CSV file for a date range.

## Install (unpacked)
1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose this folder.
3. Refresh WhatsApp Web.

After editing any file, click the reload icon on the extension's card and refresh WhatsApp Web.

## Download a release
Version tags in the format `v*` create a GitHub Release with a ZIP package. Download and extract
the ZIP, then use **Load unpacked** in `chrome://extensions` and select the extracted folder.

## Use
1. Open a channel. The **Export** button (bottom-right) turns green.
2. Pick a **From** date or a preset (7 days, 30 days, All). **To** is always today.
3. Click **Export CSV**. The file is saved to your Downloads folder.

CSV columns: `date`, `time`, `edited`, `text`.

## Settings (⚙ in the panel)
- **UI mode:** Floating button, or a Channels icon docked in a side bar.
- **Feature requests open:** a Google Form or a GitHub issue.

## Configuration
Edit the `CFG` block at the top of `content.js` (scroll timing, earliest date, the word used
to detect "followers" in other languages, feature-request URLs).

## Notes
- Only text posts are exported; images, videos and documents are skipped.
- WhatsApp Web's page structure changes occasionally. If the button stays grey on a channel,
  check the `followersRe` setting.
- This project is not affiliated with or endorsed by WhatsApp or Meta.

## Author and license
Made by [Vaibhav Soni](https://github.com/Vaibhavsoni02) (`@Vaibhavsoni02`).
Released under the [MIT License](LICENSE).
