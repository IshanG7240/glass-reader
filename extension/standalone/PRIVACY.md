# Glass Reader: privacy

Glass Reader shows the page you are on in a reader view, inside that same page.

- It reads a page only when you click its toolbar button (or press its shortcut) on it.
- Reading happens in your browser. Glass Reader has no servers, analytics or ads.
- While the reader is open, it watches supported interactive cards for changes.
  Choosing a live setting activates the corresponding control on the original
  site, which can process or save the change under your signed-in account.
  The reader reuses the conversation in tab memory until you leave or reload
  the page. It does not send the conversation to a separate widget service.
- When you use Ask and press Send or Enter, the reader enters your message in
  the open chat and uses that site's send button with your current account.
  The site can see text entered into its editor even if sending fails. The
  reader checks the conversation again to display the reply.
- If you connect it to the Glass Reader desktop app (on its options page; off until you
  do), the app's Ctrl+Alt+C also reads the page you are on, and hands it to the app on
  your own computer. The browser asks you first for access to sites and to the app;
  Disconnect takes it back.
- To read a whole ChatGPT, Claude or Gemini conversation, or a Google Doc, it asks that
  site for it with your own sign-in, the way the site's own page does.
- Your reader settings (theme, layout, text size) and notes are kept in the extension's
  own storage in your browser (one copy for every site), and a copy in the local storage
  of the site you read them on.
