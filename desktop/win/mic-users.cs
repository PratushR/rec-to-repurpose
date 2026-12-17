// Which programs hold a microphone right now, on Windows. Asks Core Audio (the documented session API) on every
// microphone: a capture session that is "active" belongs to a program that is listening.
//   mic-users.exe --once   print one line and quit
//   mic-users.exe          print a line now and whenever the list changes; quits when its stdin closes
// A line: <unix ms> <program>|<program>      e.g. "1797423423005 chrome.exe|Zoom.exe"; nothing after the time = nobody
// Built with the compiler every Windows has: csc.exe in %WINDIR%\Microsoft.NET\Framework64\v4.0.30319 (C# 5).
// (Not the registry's ConsentStore record: on the PC this was written on, Windows stopped updating it in October 2026.)
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class MMDeviceEnumerator { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices); }

[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection { [PreserveSig] int GetCount(out int count); [PreserveSig] int Item(int index, out IMMDevice device); }

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { [PreserveSig] int Activate(ref Guid iid, int context, IntPtr unused, [MarshalAs(UnmanagedType.IUnknown)] out object o); }

[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2 {
    [PreserveSig] int GetAudioSessionControl(IntPtr a, int b, out IntPtr c);
    [PreserveSig] int GetSimpleAudioVolume(IntPtr a, int b, out IntPtr c);
    [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
}

[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator { [PreserveSig] int GetCount(out int count); [PreserveSig] int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session); }

[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2 {
    [PreserveSig] int GetState(out int state);      // 0 inactive, 1 active, 2 expired
    [PreserveSig] int GetDisplayName(out IntPtr a);
    [PreserveSig] int SetDisplayName(IntPtr a, IntPtr b);
    [PreserveSig] int GetIconPath(out IntPtr a);
    [PreserveSig] int SetIconPath(IntPtr a, IntPtr b);
    [PreserveSig] int GetGroupingParam(out Guid a);
    [PreserveSig] int SetGroupingParam(IntPtr a, IntPtr b);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr a);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr a);
    [PreserveSig] int GetSessionIdentifier(out IntPtr a);
    [PreserveSig] int GetSessionInstanceIdentifier(out IntPtr a);
    [PreserveSig] int GetProcessId(out uint pid);
}

static class MicUsers {
    const int Capture = 1, ActiveDevice = 1, AllContexts = 23, ActiveSession = 1;

    static List<string> Now() {
        var names = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        var sessionManager = typeof(IAudioSessionManager2).GUID;
        IMMDeviceCollection devices; int deviceCount;
        // Looked up afresh every time: a headset plugged in mid-day is a new microphone.
        if (((IMMDeviceEnumerator)new MMDeviceEnumerator()).EnumAudioEndpoints(Capture, ActiveDevice, out devices) != 0) return new List<string>();
        devices.GetCount(out deviceCount);
        for (int d = 0; d < deviceCount; d++) {
            IMMDevice device; object o; IAudioSessionEnumerator sessions; int count;
            if (devices.Item(d, out device) != 0 || device.Activate(ref sessionManager, AllContexts, IntPtr.Zero, out o) != 0) continue;
            if (((IAudioSessionManager2)o).GetSessionEnumerator(out sessions) != 0) continue;
            sessions.GetCount(out count);
            for (int i = 0; i < count; i++) {
                object s; int state; uint pid;
                if (sessions.GetSession(i, out s) != 0) continue;
                var session = (IAudioSessionControl2)s;
                if (session.GetState(out state) != 0 || state != ActiveSession) continue;
                session.GetProcessId(out pid);
                if (pid == 0) continue;
                try { names.Add(Process.GetProcessById((int)pid).ProcessName + ".exe"); } catch (ArgumentException) { }   // it just ended
            }
        }
        return new List<string>(names);
    }

    static void Say(string users) {
        Console.WriteLine((long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds + " " + users);
        Console.Out.Flush();
    }

    static void Main(string[] args) {
        if (args.Length > 0 && args[0] == "--once") { Say(string.Join("|", Now())); return; }
        // The recorder holds our stdin open. When it ends, however it ends, so do we.
        new Thread(() => { while (Console.In.Read() >= 0) { } Environment.Exit(0); }) { IsBackground = true }.Start();
        string last = null;
        for (;;) {
            string users = string.Join("|", Now());
            if (users != last) Say(last = users);
            GC.Collect();                       // lets go of this round's audio objects
            Thread.Sleep(250);
        }
    }
}
