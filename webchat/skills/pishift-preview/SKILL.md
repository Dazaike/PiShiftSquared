---
name: pishift-preview
description: Show and iterate on a live HTML preview inside PiShift². Use when building or changing a web page, HTML report, mockup or visual demo the user should see.
---

# Live preview in PiShift²

The `preview` tool opens a page in the side panel next to the chat.

## A static page

1. Write an `.html` file inside the project. No dot-folders (`.tmp/`, `.omp/`): they are not served.
2. Keep everything local: inline CSS and JavaScript, or files referenced by relative path. The preview blocks every external host, so no CDNs, web fonts or remote images.
3. Call `preview` once with the file's path.
4. After that, just edit the files. The panel reloads itself.

## A dev server

Start the server in the background, wait for it to listen, then call `preview` with its `http://localhost:<port>` URL.

## Notes

- Only the main agent can open a preview.
- Call `preview` again only to show a different page.
