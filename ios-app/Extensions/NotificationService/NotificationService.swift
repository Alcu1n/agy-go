import UserNotifications
import Foundation

/// Decrypts zero-knowledge E2EE APNs push payloads locally on-device before displaying to the user.
/// High-risk tool approvals strip quick-approve actions so Face ID confirmation inside the app is mandatory.
final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttemptContent: UNMutableNotificationContent?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        self.contentHandler = contentHandler
        self.bestAttemptContent = (request.content.mutableCopy() as? UNMutableNotificationContent)
        guard let content = bestAttemptContent else {
            contentHandler(request.content)
            return
        }

        if let hostPub = content.userInfo["hostPublicKey"] as? String,
           let nonce = content.userInfo["nonce"] as? String,
           let ciphertext = content.userInfo["ciphertext"] as? String,
           let tag = content.userInfo["tag"] as? String {
            let box = AgyEncryptedBox(nonce: nonce, ciphertext: ciphertext, tag: tag)
            let privKey = AgyE2EECrypto.loadOrCreateDevicePrivateKey()
            if let plaintext = try? AgyE2EECrypto.decrypt(box: box, privateKey: privKey, peerPublicKeyBase64: hostPub),
               let json = try? JSONSerialization.jsonObject(with: plaintext) as? [String: Any] {
                content.title = (json["title"] as? String) ?? content.title
                content.body = (json["body"] as? String) ?? content.body
                let risk = (json["riskLevel"] as? String) ?? "RISK_LEVEL_LOW"
                if json["approvalId"] != nil && risk != "RISK_LEVEL_HIGH" {
                    content.categoryIdentifier = "AGY_TOOL_APPROVAL"
                }
            }
        }

        contentHandler(content)
    }

    override func serviceExtensionTimeWillExpire() {
        if let contentHandler, let bestAttemptContent {
            contentHandler(bestAttemptContent)
        }
    }
}
