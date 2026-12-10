# Study Guide Capture 1.4

Chrome extension that builds a study guide while you go through course content. It records transcripts automatically and captures slides when you click Capture slide. OCR and alt text run only when you choose, from the Review dashboard.

## Install or update

1. Replace the files in your existing unpacked folder, then click Reload on the extension in `chrome://extensions`. Your settings and captures stay as long as the folder path does not change.
2. Refresh any open course tabs.

## Side panel

- **Capture slide now** takes the slide area at that moment and pairs it with the transcript currently showing. Alt+Shift+S does the same.
- **Auto-capture** and **Session** switch what is recorded and where.
- **Review dashboard** and **Settings** open the dashboard in a tab.
- **Page setup** opens automatically on sites without a slide area. It holds Draw slide area, Pick transcript, Check this page, Reset this site, and Unlock text selection.
- **Recent captures** shows the latest 30 items.

## Floating button

On sites with a slide area, a Capture slide button floats over the page. Drag it anywhere. It hides itself during the screenshot. Turn it off or reset its position in Settings.

## Slides and transcripts

Transcripts are saved automatically each time the narration changes. Slide screenshots are taken only when you click Capture slide, unless Slide screenshots is set to automatic in Settings. You can capture the same slide several times as it changes. Each capture is its own card with the same transcript, and exports show the narration once.

## Alt text

Alt text is always one sentence describing the image, followed by every line of OCR text, so all slide text is indexed. Clean up the OCR text first if it picked up stray words. Editing OCR text updates the alt text automatically unless you edited the alt text yourself. Sync alt with OCR restores that link.

## Review dashboard

Filter, zoom, edit, delete, export, and run OCR or alt text on one card or a selection. Generate alt text runs OCR first on any image without it.

## Settings

Everything lives in the dashboard Settings tab: capture behavior, slide screenshot mode, floating button, processing mode, study focus, Azure AI Vision, Azure OpenAI with connection test, saved sites, sessions, and keyboard shortcuts.

## Known limits

- Chrome's built-in PDF viewer and chrome:// pages do not allow content scripts.
- The slide area is a share of the window. Redraw it if you resize the window.
- API keys are stored unencrypted in chrome.storage.local on this profile. Use dedicated keys you can rotate.
