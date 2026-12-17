// Reads a camera without ever taking it from a call app. Windows gives a camera to one app at a time, but its "shared,
// read only" mode gets in beside that app, with no setting to change. The size is the one the call app chose.
//   cam-share.exe [camera name]     runs until its stdin closes
// stdout: pictures, each one a 4-byte length (little-endian) and a JPEG. The recorder page turns them into camera.mkv.
// stderr: one line when it starts ("reading 720p HD Camera 1280x720 30 fps MJPG") or fails ("failed 0x... why").
// Not Windows' own record-to-file: it refuses webcams that send JPEG pictures (0xc00d36b4, measured 2026-12-16), and most
// USB webcams do. Built by win/build.cmd with the compiler every Windows has (C# 5, no await on Windows' own types).
using System;
using System.IO;
using System.Linq;
using System.Threading;
using Windows.Foundation;
using Windows.Graphics.Imaging;
using Windows.Media.Capture;
using Windows.Media.Capture.Frames;
using Windows.Storage.Streams;

static class CamShare {
    static T Wait<T>(IAsyncOperation<T> o) { while (o.Status == AsyncStatus.Started) Thread.Sleep(1); return o.GetResults(); }
    static T Wait<T, P>(IAsyncOperationWithProgress<T, P> o) { while (o.Status == AsyncStatus.Started) Thread.Sleep(1); return o.GetResults(); }
    static void Wait(IAsyncAction o) { while (o.Status == AsyncStatus.Started) Thread.Sleep(1); o.GetResults(); }

    static byte[] Bytes(IBuffer b) { var all = new byte[b.Length]; DataReader.FromBuffer(b).ReadBytes(all); return all; }

    /// The camera's own JPEG as it came, or a raw picture turned into one.
    static byte[] Jpeg(MediaFrameReference frame) {
        if (frame.BufferMediaFrame != null && frame.Format.Subtype == "MJPG") return Bytes(frame.BufferMediaFrame.Buffer);
        var raw = frame.VideoMediaFrame == null ? null : frame.VideoMediaFrame.SoftwareBitmap;
        if (raw == null) return null;
        using (var bitmap = SoftwareBitmap.Convert(raw, BitmapPixelFormat.Bgra8, BitmapAlphaMode.Ignore))
        using (var memory = new InMemoryRandomAccessStream()) {
            var encoder = Wait(BitmapEncoder.CreateAsync(BitmapEncoder.JpegEncoderId, memory));
            encoder.SetSoftwareBitmap(bitmap);
            Wait(encoder.FlushAsync());
            var buffer = new Windows.Storage.Streams.Buffer((uint)memory.Size);
            return Bytes(Wait(memory.GetInputStreamAt(0).ReadAsync(buffer, (uint)memory.Size, InputStreamOptions.None)));
        }
    }

    static int Main(string[] args) {
        try {
            string wanted = args.Length > 0 ? args[0] : "";
            var cameras = Wait(MediaFrameSourceGroup.FindAllAsync()).Where(g => g.SourceInfos.Any(i => i.SourceKind == MediaFrameSourceKind.Color)).ToList();
            var group = cameras.FirstOrDefault(g => wanted.StartsWith(g.DisplayName)) ?? cameras.First();
            var capture = new MediaCapture();
            Wait(capture.InitializeAsync(new MediaCaptureInitializationSettings {
                SourceGroup = group, SharingMode = MediaCaptureSharingMode.SharedReadOnly, MemoryPreference = MediaCaptureMemoryPreference.Cpu,
                StreamingCaptureMode = StreamingCaptureMode.Video,
            }));
            var source = capture.FrameSources.Values.First(s => s.Info.SourceKind == MediaFrameSourceKind.Color);
            var output = Console.OpenStandardOutput();
            var gate = new object();
            var reader = Wait(capture.CreateFrameReaderAsync(source));
            reader.FrameArrived += (r, e) => {
                if (!Monitor.TryEnter(gate)) return;       // still busy with the last picture: skip this one, never queue up
                try {
                    using (var frame = r.TryAcquireLatestFrame()) {
                        var jpeg = frame == null ? null : Jpeg(frame);
                        if (jpeg == null) return;
                        output.Write(BitConverter.GetBytes(jpeg.Length), 0, 4);
                        output.Write(jpeg, 0, jpeg.Length);
                        output.Flush();
                    }
                } catch (IOException) { Environment.Exit(0);      // the recorder is gone
                } catch (Exception x) { Console.Error.WriteLine("picture lost: " + x.Message.Trim());
                } finally { Monitor.Exit(gate); }
            };
            var status = Wait(reader.StartAsync());
            if (status != MediaFrameReaderStartStatus.Success) throw new Exception("the camera said " + status);
            var f = source.CurrentFormat;
            Console.Error.WriteLine("reading " + group.DisplayName + " " + f.VideoFormat.Width + "x" + f.VideoFormat.Height + " "
                + Math.Round((double)f.FrameRate.Numerator / f.FrameRate.Denominator) + " fps " + f.Subtype);
            while (Console.In.Read() >= 0) { }      // the recorder closes our stdin to stop us, and so does its crash
            Wait(reader.StopAsync());
            capture.Dispose();      // used here, so that .NET doesn't clean it up while pictures are still coming
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine("failed 0x" + e.HResult.ToString("x8") + " " + e.Message.Trim().Replace("\r", " ").Replace("\n", " "));
            return 1;
        }
    }
}
