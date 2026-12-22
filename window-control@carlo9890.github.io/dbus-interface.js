// SPDX-FileCopyrightText: 2026 hko9890
// SPDX-License-Identifier: MIT
// The D-Bus interface XML, kept apart from the handlers in dbus-service.js so
// the contract can be read and diffed on its own.

export const DBUS_INTERFACE_XML = `
<node>
  <interface name="org.gnome.Shell.Extensions.WindowControl">
    <!--
      One tuple per window: id, title, wm_class, wm_class_instance,
      sandboxed_app_id, is_focused, workspace index (-1 if on all), monitor
      index, pid, Meta.WindowType value. While a request that puts the window
      on another monitor waits for an answer of the window, the monitor is
      that one, so a client computes the next frame on the right workarea.
    -->
    <method name="List">
      <arg type="a(tssssbiiii)" direction="out" name="windows"/>
    </method>

    <!--
      A JSON array of one object per window. monitor_index is the monitor
      index of List, also when frame_rect is still on another one. client_type
      is x11 for an XWayland client, else wayland.
    -->
    <method name="ListDetailed">
      <arg type="s" direction="out" name="windows_json"/>
    </method>

    <method name="ListMonitors">
      <arg type="s" direction="out" name="monitors_json"/>
    </method>

    <!--
      Hides the Activities overview, then focuses and raises the window.
      Every method that answers b success answers false when no window has
      that id.
    -->
    <method name="Activate">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!-- Exact match. -->
    <method name="ActivateByTitle">
      <arg type="s" direction="in" name="title"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!-- An empty substring never matches. -->
    <method name="ActivateByTitleSubstring">
      <arg type="s" direction="in" name="substring"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!-- Exact match. -->
    <method name="ActivateByWmClass">
      <arg type="s" direction="in" name="wm_class"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!-- pid > 0: a window with an unknown pid reports 0 and never matches. -->
    <method name="ActivateByPid">
      <arg type="i" direction="in" name="pid"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!--
      Hides the Activities overview, then focuses the window without raising
      it. false also for a hidden window, which mutter does not focus: one that
      is minimized, transient for a minimized window, on another workspace, or
      hidden while the desktop is shown.
    -->
    <method name="Focus">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!-- window_id is 0 when no window has focus. -->
    <method name="GetFocused">
      <arg type="t" direction="out" name="window_id"/>
      <arg type="s" direction="out" name="title"/>
      <arg type="s" direction="out" name="wm_class"/>
    </method>

    <!--
      ERRORS RAISED BY NAME

      Move, Resize, MoveResize, ApplyRules, WaitForWindow and WaitForGeometry
      return no success flag: they complete or raise one of the names below.
      In any other method, an unexpected Error answers with GJS's own
      org.gnome.gjs.JSError.<name>; before GNOME 50, a wait method that throws
      before it starts waiting sends no reply.

        org.gnome.Shell.Extensions.WindowControl.NotFound
            no window has that id (WaitForGeometry: or it closed mid-wait)
        org.gnome.Shell.Extensions.WindowControl.Refused
            fullscreen, maximize or tiling pins the frame; the message says which
        org.gnome.Shell.Extensions.WindowControl.Timeout
            WaitForGeometry: the frame did not settle within timeout_ms
        org.gnome.Shell.Extensions.WindowControl.Disabled
            the extension was disabled while a wait, or an ApplyRules waiting
            for the rules files, was pending
        org.freedesktop.DBus.Error.InvalidArgs
            a non-positive size or wait time, a position outside -1000000 to
            1000000, a size above 1000000, timeout_ms below quiet_ms, or an
            invalid wait selector
        org.freedesktop.DBus.Error.Failed
            Move, Resize, MoveResize or ApplyRules raised something unexpected
    -->

    <method name="Move">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
    </method>

    <method name="Resize">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="i" direction="in" name="width"/>
      <arg type="i" direction="in" name="height"/>
    </method>

    <!--
      Moves and resizes in one request, as the program: a window whose
      minimum size is above the rectangle grows to it at that position, and
      the frame stays on the screen unless the window is already partly off
      it. A rectangle on another monitor makes that the window's preferred
      monitor.
    -->
    <method name="MoveResize">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="i" direction="in" name="x"/>
      <arg type="i" direction="in" name="y"/>
      <arg type="i" direction="in" name="width"/>
      <arg type="i" direction="in" name="height"/>
    </method>

    <!--
      Applies the loaded rules (rules.json and rules.d) again, as a new window
      gets them once shown: window_id 0 means every open window, any other id
      that one window. applied is the number of windows a rule matched. A
      window not yet shown, whose own first rule apply is still queued, or
      that is still in its late-identity grace period, is skipped. A window
      whose placement waits for its unmaximize is placed again: the newer
      placement replaces the pending one. A rules file change that is still
      being read is waited for, so the rules applied are the ones saved.
    -->
    <method name="ApplyRules">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="u" direction="out" name="applied"/>
    </method>

    <!-- (-1, -1, -1, -1) when no window has that id. -->
    <method name="GetGeometry">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="i" direction="out" name="x"/>
      <arg type="i" direction="out" name="y"/>
      <arg type="i" direction="out" name="width"/>
      <arg type="i" direction="out" name="height"/>
    </method>

    <!--
      'version-name' from metadata.json, as the running shell loaded it.
      metadata.json on disk can already be a newer version that the shell has
      not loaded, and on Wayland it stays that way until the user logs out.
    -->
    <method name="GetVersion">
      <arg type="s" direction="out" name="version"/>
    </method>

    <!--
      Capability names, e.g. ['rules']: what this extension supports beyond the
      methods it serves. A caller asks for a name, not a version: before v25,
      an install from extensions.gnome.org reported that site's upload number.
      A capability the extension does not have is an absent name; an extension
      too old to serve this method raises UnknownMethod, which means the same.
    -->
    <method name="GetCapabilities">
      <arg type="as" direction="out" name="capabilities"/>
    </method>

    <!--
      The usable area of the monitor: (-1, -1, -1, -1) when the index is not a
      monitor, and only then: a lookup that throws answers with an error.
    -->
    <method name="GetWorkarea">
      <arg type="i" direction="in" name="monitor_index"/>
      <arg type="i" direction="out" name="x"/>
      <arg type="i" direction="out" name="y"/>
      <arg type="i" direction="out" name="width"/>
      <arg type="i" direction="out" name="height"/>
    </method>

    <!--
      false also for a window the shell does not let minimize, a skip-taskbar
      one for example, unless it is minimized already.
    -->
    <method name="Minimize">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <method name="Unminimize">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!--
      Minimize without the shell's animation; success as Minimize reports it.
      For a window a caller hides and shows as one gesture, e.g. a popup: the
      animation shrinks the window towards its taskbar icon, or towards a
      corner of the monitor when it has none. Served by an extension that
      reports the 'no-animation' capability.
      The skip is consumed by the window's next animation. A minimize that is
      reversed before the shell has hidden the window (an unminimize within
      the same frame) runs none, and the skip then falls on the window's next
      animation of any kind. Leave a frame between the two.
    -->
    <method name="MinimizeNoAnimation">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <method name="UnminimizeNoAnimation">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!--
      Activate, restoring a minimized window without the animation. The restore
      and the activation are one call, so no frame shows the window restored
      but not focused. A window that is not minimized is activated as Activate
      does. Served by an extension that reports the 'activate-no-animation'
      capability.
    -->
    <method name="ActivateNoAnimation">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <method name="Maximize">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <method name="Unmaximize">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!--
      Fullscreen and Maximize wait until the window has answered a new frame
      asked for just before, so that the window goes back to that frame later.
      They count as done until then: ListDetailed reports the state.
    -->
    <method name="Fullscreen">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <method name="Unfullscreen">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <method name="SetAbove">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="in" name="above"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!--
      Sticky means on all workspaces. false also when the state did not take:
      mutter holds a window on all workspaces while it is on a secondary
      monitor with workspaces-only-on-primary set, and unstick() cannot
      override that.
    -->
    <method name="SetSticky">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="in" name="sticky"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!-- Asks the client to close; it may refuse or prompt. -->
    <method name="Close">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!-- A JSON array of {index, name, is_active, window_count}. -->
    <method name="ListWorkspaces">
      <arg type="s" direction="out" name="workspaces_json"/>
    </method>

    <!--
      false when the index does not exist or the switch did not take effect.
      Hides the Activities overview first, because the switch is ignored while
      the overview is shown.
    -->
    <method name="ActivateWorkspace">
      <arg type="i" direction="in" name="workspace_index"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!--
      false also when the index does not exist, or when mutter holds the window
      on all workspaces (see SetSticky). When the window is on its way to the
      primary monitor, the move waits for it and the reply is true. A newer
      request that moves the window elsewhere drops the move.
    -->
    <method name="MoveToWorkspace">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="i" direction="in" name="workspace_index"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!-- false also when the index does not exist. -->
    <method name="MoveToMonitor">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="i" direction="in" name="monitor_index"/>
      <arg type="b" direction="out" name="success"/>
    </method>

    <!--
      Replies once a window matching the selector is shown (mapped and placed
      by mutter). kind is "class", "title", "substring" or "pid"; timeout_ms
      > 0; window_id is 0 on timeout. An already shown matching window returns
      at once. The reply waits for the show because mutter's initial placement
      overrides a geometry request made before it.
      A pending call whose caller leaves the bus is dropped without a reply.
    -->
    <method name="WaitForWindow">
      <arg type="s" direction="in" name="kind"/>
      <arg type="s" direction="in" name="value"/>
      <arg type="i" direction="in" name="timeout_ms"/>
      <arg type="t" direction="out" name="window_id"/>
    </method>

    <!--
      Replies with the frame once size-changed and position-changed have been
      silent for quiet_ms (> 0) and the window has answered the new size or
      the restore that a geometry method, Maximize, Unmaximize, Fullscreen,
      Unfullscreen, MoveToMonitor, a rule or a shortcut asked of it (the
      extension waits at most 2 s, or 1 s for the restore that a rule or a
      shortcut starts, and 3 s for the one before a center rule); timeout_ms
      (>= quiet_ms) is when to give up.
      A client outside the shell cannot do this: move_resize_frame() is
      asynchronous and get_frame_rect() read straight after it still returns
      the old rect. The quiet period is not a promise: a client can resize
      itself again later.
      A pending call whose caller leaves the bus is dropped without a reply.
    -->
    <method name="WaitForGeometry">
      <arg type="t" direction="in" name="window_id"/>
      <arg type="i" direction="in" name="quiet_ms"/>
      <arg type="i" direction="in" name="timeout_ms"/>
      <arg type="i" direction="out" name="x"/>
      <arg type="i" direction="out" name="y"/>
      <arg type="i" direction="out" name="width"/>
      <arg type="i" direction="out" name="height"/>
    </method>
  </interface>
</node>
`;
