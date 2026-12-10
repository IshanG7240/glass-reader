// What an app window shows, as Windows UI Automation (the accessibility interface) sees
// it. Used for the ChatGPT desktop app (ChatGPT.exe, which also hosts Codex): its window
// title is just "ChatGPT", but the web document it draws its UI in is named after the
// chat or Codex thread that is open. Also lists a window's tabs (Windows Terminal,
// browsers) and, for apps nothing else understands, reads the text of its main document.
// Compiled into the window host (host.ps1). Only run when the reader asks.
//
// C# 5 (Windows PowerShell 5.1's Add-Type): no string interpolation, no ?.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public static class GlassReaderUia {
  // The window to start from: the given handle, else the process's main window.
  static AutomationElement Root(int pid, long hwnd) {
    IntPtr h = new IntPtr(hwnd);
    if (h == IntPtr.Zero && pid > 0) h = Process.GetProcessById(pid).MainWindowHandle;
    if (h == IntPtr.Zero) return null;
    return AutomationElement.FromHandle(h);
  }

  static ControlType TypeOf(AutomationElement e) {
    try { return e.Current.ControlType; } catch { return null; }
  }

  static string NameOf(AutomationElement e) {
    try { return e.Current.Name ?? ""; } catch { return ""; }
  }

  static string UrlOf(AutomationElement e) {
    object p;
    try { if (e.TryGetCurrentPattern(ValuePattern.Pattern, out p)) return ((ValuePattern)p).Current.Value ?? ""; } catch { }
    return "";
  }

  public static string Documents(int pid) { return Documents(pid, 0); }

  // The documents in the window (hwnd, or the process's main window when 0), as JSON:
  // [{"name":"…","url":"…"}, …], outermost first. Only the frames of pages are visited,
  // not what is inside them: a long conversation has thousands of elements. Chromium
  // builds its accessibility tree on the first request, so an empty answer is asked
  // again a few times.
  public static string Documents(int pid, long hwnd) {
    var found = new List<KeyValuePair<string, string>>();
    try {
      var root = Root(pid, hwnd);
      if (root == null) return "[]";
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
            if (TypeOf(child) == ControlType.Document) {
              found.Add(new KeyValuePair<string, string>(NameOf(child), UrlOf(child)));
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

  // The tabs in a window (Windows Terminal, browsers), as JSON:
  // [{"name":"…","selected":true}, …]. A breadth-first walk of the window's chrome that
  // never enters web content (Document) or a tab itself, within about 400 ms.
  public static string Tabs(long hwnd) {
    var sb = new StringBuilder("[");
    int n = 0;
    try {
      var root = Root(0, hwnd);
      if (root == null) return "[]";
      var walker = TreeWalker.ControlViewWalker;
      var clock = Stopwatch.StartNew();
      var queue = new Queue<KeyValuePair<AutomationElement, int>>();
      queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
      int seen = 0;
      while (queue.Count > 0 && seen < 600 && clock.ElapsedMilliseconds < 400) {
        var item = queue.Dequeue();
        seen++;
        AutomationElement child;
        try { child = walker.GetFirstChild(item.Key); } catch { continue; }
        while (child != null && clock.ElapsedMilliseconds < 400) {
          var type = TypeOf(child);
          if (type == ControlType.TabItem) {
            bool selected = false;
            object p;
            try { if (child.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) selected = ((SelectionItemPattern)p).Current.IsSelected; } catch { }
            if (n++ > 0) sb.Append(',');
            sb.Append("{\"name\":\"").Append(Esc(NameOf(child))).Append("\",\"selected\":").Append(selected ? "true" : "false").Append('}');
          } else if (type != ControlType.Document && item.Value < 14) {
            queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, item.Value + 1));
          }
          try { child = walker.GetNextSibling(child); } catch { child = null; }
        }
      }
    } catch { }
    return sb.Append(']').ToString();
  }

  // For apps nothing else understands: the window's title, its main document (name and
  // address, or null) and the text of that document or of its main edit box, through
  // TextPattern (null when there is none). As JSON:
  // {"title":"…","doc":{"name":"…","url":"…"}|null,"text":"…"|null}. Within about 1.5 s
  // for the walk; the first ask of a Chromium window can come back empty, so it is
  // asked again while time allows.
  public static string Generic(long hwnd) {
    string title = "";
    AutomationElement doc = null, edit = null;
    string text = null;
    try {
      var root = Root(0, hwnd);
      if (root != null) {
        title = NameOf(root);
        double minArea = Area(root) / 10, editArea = 0;
        var walker = TreeWalker.ControlViewWalker;
        var clock = Stopwatch.StartNew();
        for (int attempt = 0; doc == null && clock.ElapsedMilliseconds < 1200; attempt++) {
          if (attempt > 0) Thread.Sleep(250);
          var queue = new Queue<KeyValuePair<AutomationElement, int>>();
          queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
          int seen = 0;
          while (queue.Count > 0 && doc == null && seen < 800 && clock.ElapsedMilliseconds < 1500) {
            var item = queue.Dequeue();
            seen++;
            AutomationElement child;
            try { child = walker.GetFirstChild(item.Key); } catch { continue; }
            while (child != null) {
              var type = TypeOf(child);
              if (type == ControlType.Document) { doc = child; break; }
              if (type == ControlType.Edit) {
                // The main edit box: the largest, and not a small field like an address bar.
                double a = Area(child);
                if (a >= minArea && a > editArea && HasText(child)) { edit = child; editArea = a; }
              } else if (item.Value < 14) {
                queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, item.Value + 1));
              }
              try { child = walker.GetNextSibling(child); } catch { child = null; }
            }
          }
        }
        var source = doc ?? edit;
        if (source != null) {
          object p;
          try {
            if (source.TryGetCurrentPattern(TextPattern.Pattern, out p)) text = ((TextPattern)p).DocumentRange.GetText(400000);
          } catch { text = null; }
          if (text == null && doc == null) {
            // An edit box without TextPattern: its value is its text.
            object v;
            try { if (source.TryGetCurrentPattern(ValuePattern.Pattern, out v)) text = ((ValuePattern)v).Current.Value; } catch { }
          }
        }
      }
    } catch { }
    var sb = new StringBuilder("{\"title\":\"").Append(Esc(title)).Append("\",\"doc\":");
    if (doc != null) {
      // An editor's document has its text as its value, not an address: drop that.
      string url = UrlOf(doc);
      if (url.Length > 4096 || url.IndexOf("://", StringComparison.Ordinal) < 0 || url.IndexOfAny(new[] { ' ', '\n', '\r', '\t' }) >= 0) url = "";
      sb.Append("{\"name\":\"").Append(Esc(NameOf(doc))).Append("\",\"url\":\"").Append(Esc(url)).Append("\"}");
    }
    else sb.Append("null");
    sb.Append(",\"text\":");
    if (text != null) sb.Append('"').Append(EscText(text)).Append('"');
    else sb.Append("null");
    return sb.Append('}').ToString();
  }

  static double Area(AutomationElement e) {
    try {
      var r = e.Current.BoundingRectangle;
      return r.IsEmpty ? 0 : r.Width * r.Height;
    } catch { return 0; }
  }

  static bool HasText(AutomationElement e) {
    object p;
    try { return e.TryGetCurrentPattern(TextPattern.Pattern, out p) || e.TryGetCurrentPattern(ValuePattern.Pattern, out p); } catch { return false; }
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

  // Full JSON string escaping, line breaks kept; lone surrogates written as \u escapes.
  static string EscText(string s) {
    var b = new StringBuilder(s.Length + 16);
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      if (c == '"' || c == '\\') b.Append('\\').Append(c);
      else if (c == '\n') b.Append("\\n");
      else if (c == '\r') b.Append("\\r");
      else if (c == '\t') b.Append("\\t");
      else if (c < ' ' || c == (char)0x2028 || c == (char)0x2029) b.Append("\\u").Append(((int)c).ToString("x4"));
      else if (char.IsHighSurrogate(c) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1])) { b.Append(c).Append(s[i + 1]); i++; }
      else if (char.IsSurrogate(c)) b.Append("\\u").Append(((int)c).ToString("x4"));
      else b.Append(c);
    }
    return b.ToString();
  }
}
