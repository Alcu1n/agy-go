import SwiftUI
import AVFoundation

/// Native AVFoundation QR Scanner for zero-friction camera pairing.
/// Accepts `agygo://pair?...` deep links or legacy pairing JSON payloads.
public struct QRCodeScannerSheet: View {
    public let onCodeScanned: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL

    @State private var permissionStatus: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var isTorchOn = false
    @State private var hasLockedOn = false
    @State private var hintText = "对准 Mac 菜单栏上的配对二维码"

    public init(onCodeScanned: @escaping (String) -> Void) {
        self.onCodeScanned = onCodeScanned
    }

    public var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            #if targetEnvironment(simulator)
            simulatorFallback
            #else
            if permissionStatus == .authorized {
                CameraPreviewRepresentable(
                    isTorchOn: isTorchOn,
                    onCode: handleScanned
                )
                .ignoresSafeArea()
                scannerOverlay
            } else if permissionStatus == .notDetermined {
                Color.black.ignoresSafeArea()
                ProgressView()
                    .tint(.white)
            } else {
                deniedFallback
            }
            #endif

            // Top bar
            VStack {
                HStack {
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 40, height: 40)
                            .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                    }

                    Spacer()

                    #if !targetEnvironment(simulator)
                    if permissionStatus == .authorized {
                        Button {
                            isTorchOn.toggle()
                            AgyHaptics.lightTap()
                        } label: {
                            Image(systemName: isTorchOn ? "flashlight.on.fill" : "flashlight.off.fill")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(isTorchOn ? AgyTheme.warning : .white)
                                .frame(width: 40, height: 40)
                                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                        }
                    }
                    #endif
                }
                .padding(.horizontal, 20)
                .padding(.top, 18)

                Spacer()
            }
        }
        .task {
            #if !targetEnvironment(simulator)
            if permissionStatus == .notDetermined {
                let granted = await AVCaptureDevice.requestAccess(for: .video)
                permissionStatus = granted ? .authorized : .denied
            }
            #endif
        }
    }

    private var scannerOverlay: some View {
        VStack(spacing: 26) {
            Spacer()

            ZStack {
                RoundedRectangle(cornerRadius: 30, style: .continuous)
                    .strokeBorder(
                        hasLockedOn ? AgyTheme.success : Color.white.opacity(0.85),
                        lineWidth: hasLockedOn ? 3.5 : 2
                    )
                    .frame(width: 248, height: 248)
                    .background(
                        RoundedRectangle(cornerRadius: 30, style: .continuous)
                            .fill(hasLockedOn ? AgyTheme.success.opacity(0.14) : Color.clear)
                    )
                    .animation(.spring(response: 0.28, dampingFraction: 0.78), value: hasLockedOn)

                if hasLockedOn {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 54))
                        .foregroundStyle(AgyTheme.success)
                        .transition(.scale.combined(with: .opacity))
                }
            }

            Text(hintText)
                .font(.system(size: 14.5, weight: .medium))
                .foregroundStyle(.white)
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 14, style: .continuous))

            Spacer()
        }
    }

    private var deniedFallback: some View {
        VStack(spacing: 16) {
            Image(systemName: "camera.fill")
                .font(.system(size: 38))
                .foregroundStyle(.white.opacity(0.7))
            Text("需要相机权限才能扫码")
                .font(.headline)
                .foregroundStyle(.white)
            Text("你也可以直接返回，使用「6 位配对码」或同局域网一键连接。")
                .font(.subheadline)
                .foregroundStyle(.white.opacity(0.68))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 36)
            Button("前往系统设置开启") {
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    openURL(url)
                }
            }
            .buttonStyle(.borderedProminent)
            .tint(AgyTheme.accent)
        }
    }

    private var simulatorFallback: some View {
        VStack(spacing: 16) {
            Image(systemName: "qrcode.viewfinder")
                .font(.system(size: 46))
                .foregroundStyle(AgyTheme.accent)
            Text("模拟器不支持实时相机")
                .font(.headline)
                .foregroundStyle(.white)
            Text("在真机上可直接对准 Mac 菜单栏二维码秒连；在模拟器请返回点击局域网自动发现或输入 6 位配对码。")
                .font(.subheadline)
                .foregroundStyle(.white.opacity(0.68))
                .multilineTextAlignment(.center)
                .padding(.horizontal, 34)
            Button("返回") {
                dismiss()
            }
            .buttonStyle(.borderedProminent)
            .tint(AgyTheme.accent)
        }
    }

    private func handleScanned(_ raw: String) {
        guard !hasLockedOn else { return }
        guard PairingDeepLinkParser.looksLikePairingInput(raw) else {
            hintText = "这不是 Agy Go 配对二维码"
            return
        }
        hasLockedOn = true
        hintText = "已识别，正在配对…"
        AgyHaptics.success()
        Task {
            try? await Task.sleep(for: .milliseconds(260))
            await MainActor.run {
                onCodeScanned(raw)
                dismiss()
            }
        }
    }
}

#if !targetEnvironment(simulator)
private struct CameraPreviewRepresentable: UIViewControllerRepresentable {
    let isTorchOn: Bool
    let onCode: @MainActor @Sendable (String) -> Void

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let vc = QRScannerViewController()
        vc.onCode = onCode
        return vc
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {
        uiViewController.setTorch(isTorchOn)
    }
}

private final class QRMetadataCaptureController: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
    let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "com.agygo.qr.session")
    private var hasConfigured = false
    private let lock = NSLock()
    private var onCodeHandler: (@MainActor @Sendable (String) -> Void)?

    func setOnCode(_ handler: (@MainActor @Sendable (String) -> Void)?) {
        lock.lock()
        onCodeHandler = handler
        lock.unlock()
    }

    func start() {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.configureSessionIfNeeded()
            if !self.session.isRunning {
                self.session.startRunning()
            }
        }
    }

    func stop() {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            if self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }

    private func configureSessionIfNeeded() {
        guard !hasConfigured else { return }
        hasConfigured = true
        guard let videoDevice = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: videoDevice),
              session.canAddInput(input) else { return }
        session.addInput(input)

        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else { return }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
        output.metadataObjectTypes = [.qr]
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let readable = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let value = readable.stringValue, !value.isEmpty else { return }
        lock.lock()
        let handler = onCodeHandler
        lock.unlock()
        guard let handler else { return }
        Task { @MainActor in
            handler(value)
        }
    }
}

@MainActor
private final class QRScannerViewController: UIViewController {
    var onCode: (@MainActor @Sendable (String) -> Void)? {
        didSet { controller.setOnCode(onCode) }
    }
    private let controller = QRMetadataCaptureController()
    private var previewLayer: AVCaptureVideoPreviewLayer?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let preview = AVCaptureVideoPreviewLayer(session: controller.session)
        preview.videoGravity = .resizeAspectFill
        preview.frame = view.bounds
        view.layer.addSublayer(preview)
        self.previewLayer = preview
        controller.start()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        controller.stop()
    }

    func setTorch(_ on: Bool) {
        guard let device = AVCaptureDevice.default(for: .video), device.hasTorch else { return }
        do {
            try device.lockForConfiguration()
            device.torchMode = on ? .on : .off
            device.unlockForConfiguration()
        } catch {
            // ignore
        }
    }
}
#endif
