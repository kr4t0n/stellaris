#if DEBUG
  import BoardKit
  import Foundation

  /// The fake board's runners, timed from the moment they are asked for, as the web's fake board
  /// times its own: the captured answer can't hold them, since the capture writes every time as
  /// one. runner-1, where the demo project lives, offers three CLIs, with Claude's windows near a
  /// limit and its extra usage, Codex's numbers old with its credits, and Antigravity's
  /// third-party pool spent, one window reported days before the rest. studio's Claude is paused
  /// and limited while its board sync retries after a failed try; rig, on another release with no
  /// git email, offers an Antigravity signed out that never reported; and laptop, away and paused,
  /// shares runner-1's Claude numbers and never reported Codex's.
  enum RunnerSample {
    static func runners(at date: Date = .now) -> [Any] {
      let now = date.epochMilliseconds
      func at(_ minutes: Double) -> String {
        isoString(epochMilliseconds: now + Int64(minutes * 60_000))
      }
      let day = 24.0 * 60
      let claude: [String: Any] = [
        "observedAt": at(-8), "source": "turn", "status": "allowed", "limitedUntil": NSNull(),
        "limitedBy": NSNull(), "plan": "max", "credits": NSNull(),
        "extraUsage": [
          "enabled": true, "monthlyLimit": 5000, "usedCredits": 1234, "currency": "USD",
        ],
        "windows": [
          window("five_hour", 300, 43, at(170), at(-8)),
          window("seven_day", 10080, 85, at(3 * day + 120), at(-8)),
          window("model:Fable", 10080, 0, at(3 * day + 120), at(-8), label: "Fable"),
        ],
      ]
      var laptopClaude = claude
      laptopClaude["observedAt"] = at(-3 * day)
      let codex: [String: Any] = [
        "observedAt": at(-22), "source": "turn", "status": "allowed", "limitedUntil": NSNull(),
        "limitedBy": NSNull(), "plan": "prolite", "extraUsage": NSNull(),
        "credits": ["hasCredits": true, "unlimited": false, "balance": "1234.5"],
        "windows": [window("primary", 10080, 46, at(29 * 60), at(-22))],
      ]
      let spent = at(35.5 * 60)
      let antigravity: [String: Any] = [
        "observedAt": at(-13), "source": "read", "status": "warning", "limitedUntil": NSNull(),
        "limitedBy": NSNull(), "plan": NSNull(), "credits": NSNull(), "extraUsage": NSNull(),
        "windows": [
          window("gemini-weekly", 10080, 85.68, at(4 * day), at(-13), label: "Gemini Models"),
          window("3p-weekly", 10080, 100, spent, at(-13), label: "Claude and GPT models"),
          window("3p-5h", 300, 0, nil, at(-3 * day), label: "Claude and GPT models"),
          window("gemini-5h", 300, 0, at(287), at(-13), label: "Gemini Models"),
        ],
        "pools": [
          [
            "key": "gemini", "label": "Gemini Models", "limited": false,
            "limitedUntil": NSNull(), "limitedBy": NSNull(), "observedAt": at(-13),
          ],
          [
            "key": "3p", "label": "Claude and GPT models", "limited": true,
            "limitedUntil": spent, "limitedBy": "3p-weekly", "observedAt": at(-13),
          ],
        ],
      ]
      let studioClaude: [String: Any] = [
        "observedAt": at(-3), "source": "turn", "status": "limited", "limitedUntil": at(40),
        "limitedBy": "five_hour", "plan": "pro", "credits": NSNull(), "extraUsage": NSNull(),
        "windows": [
          window("five_hour", 300, 100, at(40), at(-3)),
          window("seven_day", 10080, 62, at(2 * day), at(-3)),
        ],
      ]
      return [
        [
          "name": "runner-1", "os": "linux", "clis": ["claude", "codex", "antigravity"],
          "capabilities": ["python", "node", "go", "rust", "k8s"], "version": "test",
          "gitIdentityMissing": [], "cliGaps": [:], "status": "connected", "lastSeen": at(-1),
          "quotas": ["claude": claude, "codex": codex, "antigravity": antigravity],
          "sync": sync(at, phase: "done", files: 15152, finished: true),
        ],
        [
          "name": "studio", "os": "darwin", "clis": ["claude"], "capabilities": [],
          "version": "test", "gitIdentityMissing": [], "cliGaps": [:], "status": "connected",
          "lastSeen": at(-1), "quotas": ["claude": studioClaude],
          "pausedClis": ["claude": ["at": at(-120), "by": "user"]],
          "sync": sync(at, phase: "fetching", files: 6200, attempt: 3),
        ],
        [
          "name": "rig", "os": "linux", "clis": ["antigravity"], "capabilities": ["gpu"],
          "version": "0.4.3", "gitIdentityMissing": ["email"],
          "cliGaps": ["antigravity": "signed_out"], "status": "connected", "lastSeen": at(-1),
        ],
        [
          "name": "laptop", "os": "darwin", "clis": ["claude", "codex"], "capabilities": [],
          "version": "test", "gitIdentityMissing": [], "cliGaps": [:],
          "status": "disconnected", "lastSeen": at(-3 * day),
          "paused": ["at": at(-day), "by": "user"], "quotas": ["claude": laptopClaude],
        ],
      ]
    }

    private static func window(
      _ key: String, _ minutes: Int, _ used: Double, _ resetsAt: String?, _ observedAt: String,
      label: String? = nil
    ) -> [String: Any] {
      var window: [String: Any] = [
        "key": key, "minutes": minutes, "usedPercent": used,
        "resetsAt": resetsAt ?? NSNull(), "observedAt": observedAt,
      ]
      if let label {
        window["label"] = label
      }
      return window
    }

    private static func sync(
      _ at: (Double) -> String, phase: String, files: Int, attempt: Int = 1,
      finished: Bool = false
    ) -> [String: Any] {
      var sync: [String: Any] = [
        "phase": phase, "files": files, "totalFiles": 15152, "bytes": 1_000_000,
        "totalBytes": NSNull(), "attempt": attempt, "startedAt": at(-3), "updatedAt": at(0),
      ]
      if finished {
        sync["finishedAt"] = at(-2)
      } else {
        sync["error"] = "the server answered 503"
        sync["nextTryAt"] = at(1.5)
      }
      return sync
    }
  }
#endif
