import AppKit
import Foundation
import UserNotifications

struct FocusTarget: Codable {
  let app: String?
  let bundleId: String?
  let tty: String?
  let title: String?
}

struct NotificationPayload: Codable {
  let title: String
  let subtitle: String?
  let body: String?
  let group: String
  let thread: String?
  let sound: String?
  let focus: FocusTarget?
}

func printJSON(_ object: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: object, options: []),
     let line = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
  }
}

func runProcess(_ path: String, _ args: [String]) -> (code: Int32, output: String) {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: path)
  process.arguments = args
  let pipe = Pipe()
  process.standardOutput = pipe
  process.standardError = pipe
  do {
    try process.run()
    process.waitUntilExit()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    return (process.terminationStatus, String(data: data, encoding: .utf8) ?? "")
  } catch {
    return (-1, "")
  }
}

func focusTerminal(_ target: FocusTarget) -> Bool {
  if target.app == "Ghostty", let tty = target.tty, !tty.isEmpty {
    let script = """
    on run argv
      tell application "Ghostty"
        repeat with s in terminals
          if ((tty of s) as text) is equal to ((item 1 of argv) as text) then
            focus s
            activate
            return "focused"
          end if
        end repeat
        if (item 2 of argv) is not "" then
          set matches to {}
          repeat with s in terminals
            if ((name of s) as text) contains ((item 2 of argv) as text) then set end of matches to s
          end repeat
          if (count of matches) is 1 then
            focus (item 1 of matches)
            activate
            return "focused"
          end if
        end if
        activate
        return "app"
      end tell
    end run
    """
    let result = runProcess("/usr/bin/osascript", ["-e", script, tty, target.title ?? ""])
    if result.code == 0, result.output.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("focused") {
      return true
    }
  }
  if let bundleId = target.bundleId, !bundleId.isEmpty,
     let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first,
     app.activate(options: [.activateAllWindows]) {
    return true
  }
  if let app = target.app, !app.isEmpty {
    return runProcess("/usr/bin/open", ["-a", app]).code == 0
  }
  return false
}

func focusFromRequest(_ request: UNNotificationRequest) -> FocusTarget? {
  guard let encoded = request.content.userInfo["dshTuiFocus"] as? String,
        let data = encoded.data(using: .utf8) else { return nil }
  return try? JSONDecoder().decode(FocusTarget.self, from: data)
}

final class Delegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
  let deliverMode: Bool
  let focusTest: FocusTarget?

  init(deliverMode: Bool, focusTest: FocusTarget?) {
    self.deliverMode = deliverMode
    self.focusTest = focusTest
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let center = UNUserNotificationCenter.current()
    center.delegate = self
    if let target = focusTest {
      printJSON(["ok": focusTerminal(target)])
      exit(0)
    }
    if deliverMode {
      deliver()
      return
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) {
      exit(4)
    }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter,
                              didReceive response: UNNotificationResponse,
                              withCompletionHandler completionHandler: @escaping () -> Void) {
    if let target = focusFromRequest(response.notification.request) {
      _ = focusTerminal(target)
    }
    completionHandler()
    exit(0)
  }

  private func deliver() {
    let center = UNUserNotificationCenter.current()
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let payload = try? JSONDecoder().decode(NotificationPayload.self, from: input) else {
      printJSON(["ok": false, "reason": "bad-payload"])
      exit(2)
    }
    center.requestAuthorization(options: [.alert, .sound]) { granted, error in
      if !granted {
        printJSON(["ok": false, "reason": "denied", "detail": error?.localizedDescription ?? ""])
        exit(3)
      }
      if let error = error {
        printJSON(["ok": false, "reason": "authorization-failed", "detail": error.localizedDescription])
        exit(2)
      }
      let content = UNMutableNotificationContent()
      content.title = payload.title
      if let subtitle = payload.subtitle, !subtitle.isEmpty {
        content.subtitle = subtitle
      }
      if let body = payload.body, !body.isEmpty {
        content.body = body
      }
      if let thread = payload.thread, !thread.isEmpty {
        content.threadIdentifier = thread
      }
      if let sound = payload.sound, !sound.isEmpty {
        content.sound = sound == "default"
          ? .default
          : UNNotificationSound(named: UNNotificationSoundName(sound + ".aiff"))
      }
      if let focus = payload.focus,
         let encoded = try? JSONEncoder().encode(focus),
         let json = String(data: encoded, encoding: .utf8) {
        content.userInfo = ["dshTuiFocus": json]
      }
      let request = UNNotificationRequest(identifier: payload.group, content: content, trigger: nil)
      center.removeDeliveredNotifications(withIdentifiers: [payload.group])
      center.add(request) { addError in
        if let addError = addError {
          printJSON(["ok": false, "reason": "add-failed", "detail": addError.localizedDescription])
          exit(1)
        }
        printJSON(["ok": true])
        exit(0)
      }
    }
  }
}

let args = Array(CommandLine.arguments.dropFirst())
var deliverMode = false
var focusTest: FocusTarget?
if args.first == "--deliver" {
  deliverMode = true
} else if args.first == "--focus-test" {
  let input = FileHandle.standardInput.readDataToEndOfFile()
  guard let target = try? JSONDecoder().decode(FocusTarget.self, from: input) else {
    printJSON(["ok": false, "reason": "bad-focus"])
    exit(2)
  }
  focusTest = target
} else if args.first == "--diagnose" {
  UNUserNotificationCenter.current().getNotificationSettings { settings in
    let status: String
    switch settings.authorizationStatus {
    case .authorized: status = "authorized"
    case .denied: status = "denied"
    case .notDetermined: status = "notDetermined"
    case .provisional: status = "provisional"
    case .ephemeral: status = "ephemeral"
    @unknown default: status = "unknown"
    }
    printJSON(["ok": true, "authorization": status])
    exit(0)
  }
  RunLoop.main.run()
  exit(0)
}
let app = NSApplication.shared
let delegate = Delegate(deliverMode: deliverMode, focusTest: focusTest)
app.delegate = delegate
app.setActivationPolicy(.prohibited)
app.run()
