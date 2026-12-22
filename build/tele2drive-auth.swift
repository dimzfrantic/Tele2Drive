import Foundation
import LocalAuthentication

let args = CommandLine.arguments
if args.contains("--probe") {
  var error: NSError?
  let ok = LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: &error)
  if ok {
    print("ok")
    exit(0)
  }
  fputs((error?.localizedDescription ?? "unavailable") + "\n", stderr)
  exit(2)
}

let reason = args.dropFirst().first ?? "Tele2Drive"
let context = LAContext()
var error: NSError?
guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
  fputs("unavailable\n", stderr)
  exit(2)
}

let sem = DispatchSemaphore(value: 0)
var success = false
context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
  success = ok
  sem.signal()
}
while sem.wait(timeout: .now() + 0.05) == .timedOut {
  RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
}
exit(success ? 0 : 1)
