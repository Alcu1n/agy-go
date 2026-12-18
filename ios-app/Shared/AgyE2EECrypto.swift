import Foundation
import CryptoKit
import Security

public struct AgyEncryptedBox: Codable, Sendable, Equatable {
    public let nonce: String
    public let ciphertext: String
    public let tag: String

    public init(nonce: String, ciphertext: String, tag: String) {
        self.nonce = nonce
        self.ciphertext = ciphertext
        self.tag = tag
    }
}

public enum AgyCryptoError: Error, LocalizedError {
    case invalidPublicKey
    case invalidCiphertext
    case keychainFailure(OSStatus)

    public var errorDescription: String? {
        switch self {
        case .invalidPublicKey: return "无效的 X25519 公钥"
        case .invalidCiphertext: return "密文格式或认证标签校验失败"
        case .keychainFailure(let status): return "Keychain 访问失败 (\(status))"
        }
    }
}

/// Zero-Knowledge E2EE Cryptography compatible with bridge-node & relay-edge:
/// X25519 ECDH + HKDF-SHA256 ("agy-go-e2ee-salt-v1" / "agy-go-chacha-key") + ChaCha20-Poly1305.
public enum AgyE2EECrypto {
    private static let salt = Data("agy-go-e2ee-salt-v1".utf8)
    private static let info = Data("agy-go-chacha-key".utf8)
    private static let privateKeyAccount = "com.agygo.device.x25519.privatekey"

    public static func loadOrCreateDevicePrivateKey() -> Curve25519.KeyAgreement.PrivateKey {
        if let stored = readKeychainData(account: privateKeyAccount),
           let key = try? Curve25519.KeyAgreement.PrivateKey(rawRepresentation: stored) {
            return key
        }
        let fresh = Curve25519.KeyAgreement.PrivateKey()
        _ = saveKeychainData(fresh.rawRepresentation, account: privateKeyAccount)
        return fresh
    }

    public static func devicePublicKeyBase64() -> String {
        loadOrCreateDevicePrivateKey().publicKey.rawRepresentation.base64EncodedString()
    }

    public static func deriveSymmetricKey(
        privateKey: Curve25519.KeyAgreement.PrivateKey,
        peerPublicKeyBase64: String
    ) throws -> SymmetricKey {
        guard let peerData = Data(base64Encoded: peerPublicKeyBase64), peerData.count == 32 else {
            throw AgyCryptoError.invalidPublicKey
        }
        let peerPub = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peerData)
        let shared = try privateKey.sharedSecretFromKeyAgreement(with: peerPub)
        return shared.hkdfDerivedSymmetricKey(
            using: SHA256.self,
            salt: salt,
            sharedInfo: info,
            outputByteCount: 32
        )
    }

    public static func encrypt(
        plaintext: Data,
        privateKey: Curve25519.KeyAgreement.PrivateKey,
        peerPublicKeyBase64: String
    ) throws -> AgyEncryptedBox {
        let key = try deriveSymmetricKey(privateKey: privateKey, peerPublicKeyBase64: peerPublicKeyBase64)
        let sealed = try ChaChaPoly.seal(plaintext, using: key)
        return AgyEncryptedBox(
            nonce: Data(sealed.nonce).base64EncodedString(),
            ciphertext: sealed.ciphertext.base64EncodedString(),
            tag: sealed.tag.base64EncodedString()
        )
    }

    public static func decrypt(
        box: AgyEncryptedBox,
        privateKey: Curve25519.KeyAgreement.PrivateKey,
        peerPublicKeyBase64: String
    ) throws -> Data {
        guard let nonceData = Data(base64Encoded: box.nonce),
              let cipherData = Data(base64Encoded: box.ciphertext),
              let tagData = Data(base64Encoded: box.tag) else {
            throw AgyCryptoError.invalidCiphertext
        }
        let key = try deriveSymmetricKey(privateKey: privateKey, peerPublicKeyBase64: peerPublicKeyBase64)
        let nonce = try ChaChaPoly.Nonce(data: nonceData)
        let sealedBox = try ChaChaPoly.SealedBox(nonce: nonce, ciphertext: cipherData, tag: tagData)
        return try ChaChaPoly.open(sealedBox, using: key)
    }

    /// Extract SPKI SHA-256 hash of a server X.509 certificate for LAN TLS 1.3 Public Key Pinning.
    public static func publicKeySHA256Base64(from trust: SecTrust) -> String? {
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
              let leaf = chain.first,
              let key = SecCertificateCopyKey(leaf),
              let keyData = SecKeyCopyExternalRepresentation(key, nil) as Data? else {
            return nil
        }
        // Prefix standard ASN.1 SPKI header for EC P-256 (prime256v1) 65-byte uncompressed public keys
        let ecP256SpkiPrefix = Data([
            0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01,
            0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00
        ])
        let spkiData = keyData.count == 65 ? (ecP256SpkiPrefix + keyData) : keyData
        let digest = SHA256.hash(data: spkiData)
        return Data(digest).base64EncodedString()
    }

    @discardableResult
    public static func saveKeychainData(_ data: Data, account: String) -> OSStatus {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        SecItemDelete(query as CFDictionary)
        var item = query
        item[kSecValueData as String] = data
        return SecItemAdd(item as CFDictionary, nil)
    }

    public static func readKeychainData(account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess else { return nil }
        return result as? Data
    }

    @discardableResult
    public static func deleteKeychainData(account: String) -> OSStatus {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: account
        ]
        return SecItemDelete(query as CFDictionary)
    }
}
