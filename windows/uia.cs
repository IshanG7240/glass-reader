// What an app window shows, as Windows UI Automation (the accessibility interface) sees
// it. Used for the ChatGPT desktop app (ChatGPT.exe, which also hosts Codex): its window
// title is just "ChatGPT", but the web document it draws its UI in is named after the
// chat or Codex thread that is open. Compiled into the window host (host.ps1).
//
// C# 5 (Windows PowerShell 5.1's Add-Type): no string interpolation, no ?.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class GlassReaderUia {
  // The documents in the process's main window, as JSON: [{"name":"…","url":"…"}, …],
  // outermost first. Only the frames of pages are visited, not what is inside them: a
  // long conversation has thousands of elements. Chromium builds its accessibility tree
  // on the first request, so an empty answer is asked again a few times.
  public static string Documents(int pid) {
    var found = new List<KeyValuePair<string, string>>();
    try {
      IntPtr h = Process.GetProcessById(pid).MainWindowHandle;
      if (h == IntPtr.Zero) return "[]";
      var root = AutomationElement.FromHandle(h);
      var walker = TreeWalker.ControlViewWalker;
      for (int attempt = 0; attempt < 6 && found.Count == 0; attempt++) {
        if (attempt > 0) Thread.Sleep(350);
        var queue = new Queue<KeyValuePair<AutomationElement, int>>();
        queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
        int seen = 0;
        while (queue.Count > 0 && seen < 400) {
          var item = queue.Dequeue();
          seen++;
          AutomationElement child;
          try { child = walker.GetFirstChild(item.Key); } catch { continue; }
          while (child != null) {
            bool doc = false;
            try { doc = child.Current.ControlType == ControlType.Document; } catch { }
            if (doc) {
              string url = "";
              object p;
              try { if (child.TryGetCurrentPattern(ValuePattern.Pattern, out p)) url = ((ValuePattern)p).Current.Value ?? ""; } catch { }
              string name = "";
              try { name = child.Current.Name ?? ""; } catch { }
              found.Add(new KeyValuePair<string, string>(name, url));
            } else if (item.Value < 12) {
              queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, item.Value + 1));
            }
            try { child = walker.GetNextSibling(child); } catch { child = null; }
          }
        }
      }
    } catch { }
    var sb = new StringBuilder("[");
    for (int i = 0; i < found.Count; i++) {
      if (i > 0) sb.Append(',');
      sb.Append("{\"name\":\"").Append(Esc(found[i].Key)).Append("\",\"url\":\"").Append(Esc(found[i].Value)).Append("\"}");
    }
    return sb.Append(']').ToString();
  }

  static string Esc(string s) {
    var b = new StringBuilder();
    foreach (var c in s) {
      if (c == '"' || c == '\\') b.Append('\\').Append(c);
      else if (c < ' ') b.Append(' ');
      else b.Append(c);
    }
    return b.ToString();
  }
}
