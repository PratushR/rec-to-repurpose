// Which programs are taking pictures from a camera right now, on Windows. Asks Media Foundation's sensor activity monitor
// (documented API), which also sees the other programs while our own cam-share.exe reads the same camera.
//   cam-users.exe          print a line now and whenever the list changes; quits when its stdin closes
// A line: <unix ms> <program>|<program>      e.g. "1797423423005 chrome.exe|Zoom.exe"; nothing after the time = nobody
// Any camera counts, virtual ones too. Our own programs (cam-share.exe, electron.exe) are left out.
// Windows calls us when something changes, so there is no asking in a loop.
// Built by win/build.cmd with the compiler every Windows has (C# 5). Interfaces: mfidl.h, checked against microsoft/windows-rs.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

[ComImport, Guid("D0CEF145-B3F4-4340-A2E5-7A5080CA05CB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMFSensorActivityMonitor { [PreserveSig] int Start(); [PreserveSig] int Stop(); }

[ComImport, Guid("DE5072EE-DBE3-46DC-8A87-B6F631194751"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMFSensorActivitiesReportCallback { [PreserveSig] int OnActivitiesReport(IMFSensorActivitiesReport report); }

[ComImport, Guid("683F7A5E-4A19-43CD-B1A9-DBF4AB3F7777"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMFSensorActivitiesReport { [PreserveSig] int GetCount(out int count); [PreserveSig] int GetActivityReport(int index, out IMFSensorActivityReport camera); }

[ComImport, Guid("3E8C4BE1-A8C2-4528-90DE-2851BDE5FEAD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMFSensorActivityReport {
    [PreserveSig] int GetFriendlyName(IntPtr name, int size, out int written);
    [PreserveSig] int GetSymbolicLink(IntPtr link, int size, out int written);
    [PreserveSig] int GetProcessCount(out int count);
    [PreserveSig] int GetProcessActivity(int index, out IMFSensorProcessActivity process);
}

[ComImport, Guid("39DC7F4A-B141-4719-813C-A7F46162A2B8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMFSensorProcessActivity { [PreserveSig] int GetProcessId(out int pid); [PreserveSig] int GetStreamingState(out int streaming); }

class CamUsers : IMFSensorActivitiesReportCallback {
    [DllImport("mfplat.dll")] static extern int MFStartup(int version, int flags);
    [DllImport("mfsensorgroup.dll")] static extern int MFCreateSensorActivityMonitor(IMFSensorActivitiesReportCallback callback, out IMFSensorActivityMonitor monitor);
    const int MF_VERSION = 0x00020070;

    static readonly HashSet<string> Ours = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "cam-share.exe", "electron.exe", "cam-users.exe" };
    static string now = "", last;
    static bool ready;

    /// Every report is the whole picture: all cameras some program has open. Open is not enough, only "streaming" counts:
    /// Chrome and others open a camera for a moment just to list it.
    public int OnActivitiesReport(IMFSensorActivitiesReport report) {
        var names = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        int cameras, count;
        report.GetCount(out cameras);
        for (int c = 0; c < cameras; c++) {
            IMFSensorActivityReport camera;
            if (report.GetActivityReport(c, out camera) != 0 || camera.GetProcessCount(out count) != 0) continue;
            for (int i = 0; i < count; i++) {
                IMFSensorProcessActivity process; int streaming, pid;
                if (camera.GetProcessActivity(i, out process) != 0 || process.GetStreamingState(out streaming) != 0 || streaming == 0) continue;
                process.GetProcessId(out pid);
                try { names.Add(Process.GetProcessById(pid).ProcessName + ".exe"); } catch (ArgumentException) { }   // it just ended
            }
        }
        names.ExceptWith(Ours);
        lock (Ours) { now = string.Join("|", names); Say(); }
        return 0;
    }

    static void Say() {
        if (!ready || now == last) return;
        Console.WriteLine((long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds + " " + (last = now));
        Console.Out.Flush();
    }

    static int Main() {
        IMFSensorActivityMonitor monitor = null;
        int hr = MFStartup(MF_VERSION, 0);
        if (hr == 0) hr = MFCreateSensorActivityMonitor(new CamUsers(), out monitor);
        if (hr == 0) hr = monitor.Start();
        if (hr != 0) { Console.Error.WriteLine("failed 0x" + hr.ToString("x8")); return 1; }
        // The first report is always empty and the true one follows about 25 ms later (measured 2026-12-16): wait for it.
        Thread.Sleep(300);
        lock (Ours) { ready = true; Say(); }
        while (Console.In.Read() >= 0) { }       // the recorder holds our stdin open. When it ends, however it ends, so do we.
        monitor.Stop();
        return 0;
    }
}
