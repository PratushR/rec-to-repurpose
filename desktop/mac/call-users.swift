// What mic-users.exe and cam-users.exe do on Windows, for a Mac (macOS 14 or newer).
//   call-users mic    the programs recording from a microphone, by bundle name: "1797423423005 us.zoom.xos|com.google.Chrome.helper"
//   call-users cam    "1797423423005 camera" while any program uses a camera. A Mac doesn't say which one, and counts us too.
// Prints a line now and whenever the answer changes; ends when its stdin closes. It only asks who is recording and never
// opens a microphone or camera itself, so it needs no permission.
// Asks twice a second: Core Audio's own change notices are reported not to arrive reliably.
// Built by mac/build.sh.
import CoreAudio
import CoreMediaIO
import Foundation

func number(_ id: AudioObjectID, _ what: AudioObjectPropertySelector) -> UInt32? {
    var address = AudioObjectPropertyAddress(mSelector: what, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var value: UInt32 = 0, size = UInt32(MemoryLayout<UInt32>.size)
    return AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value) == noErr ? value : nil
}

func name(_ id: AudioObjectID) -> String {
    var address = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyBundleID, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var value: Unmanaged<CFString>?, size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    if AudioObjectGetPropertyData(id, &address, 0, nil, &size, &value) == noErr, let text = value?.takeRetainedValue() as String?, !text.isEmpty { return text }
    // A bare program has no bundle name: its file name then.
    var path = [CChar](repeating: 0, count: 4096)
    guard let pid = number(id, kAudioProcessPropertyPID), proc_pidpath(Int32(bitPattern: pid), &path, UInt32(path.count)) > 0 else { return "" }
    return URL(fileURLWithPath: String(cString: path)).lastPathComponent
}

/// nil = this Mac can't tell.
func microphoneUsers() -> [String]? {
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    let system = AudioObjectID(kAudioObjectSystemObject)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return nil }
    return ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size).filter { number($0, kAudioProcessPropertyIsRunningInput) == 1 }.map(name)
}

func cameraUsers() -> [String]? {
    var address = CMIOObjectPropertyAddress(mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyDevices), mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal), mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
    let system = CMIOObjectID(kCMIOObjectSystemObject)
    var size: UInt32 = 0, used: UInt32 = 0
    guard CMIOObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
    var ids = [CMIOObjectID](repeating: 0, count: Int(size) / MemoryLayout<CMIOObjectID>.size)
    if size > 0 { guard CMIOObjectGetPropertyData(system, &address, 0, nil, size, &used, &ids) == noErr else { return nil } }
    address.mSelector = CMIOObjectPropertySelector(kCMIODevicePropertyDeviceIsRunningSomewhere)
    let busy = ids.contains { id in
        var on: UInt32 = 0
        return CMIOObjectGetPropertyData(id, &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &used, &on) == noErr && on != 0
    }
    return busy ? ["camera"] : []
}

let ask = CommandLine.arguments.last == "cam" ? cameraUsers : microphoneUsers
Thread.detachNewThread {           // the app closes our stdin to stop us, and so does its crash
    while FileHandle.standardInput.availableData.count > 0 {}
    exit(0)
}
var last: [String]? = nil
while true {
    guard let found = ask() else {
        FileHandle.standardError.write("this Mac can't say who is recording (macOS 14 or newer is needed)\n".data(using: .utf8)!)
        exit(1)
    }
    let users = Array(Set(found.filter { !$0.isEmpty })).sorted()
    if users != last {
        last = users
        print(Int(Date().timeIntervalSince1970 * 1000), users.joined(separator: "|"))
        fflush(stdout)
    }
    Thread.sleep(forTimeInterval: 0.5)
}
