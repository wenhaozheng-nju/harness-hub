#if os(iOS)
import Darwin
import Foundation
import ObjectiveC.message
import ObjectiveC.runtime
import SwiftUI
import UIKit

/// Pure-UIKit / ObjC-runtime native multi-select photo picker (PHPickerViewController with UIImagePickerController fallback).
/// Avoids _PhotosUI_SwiftUI Swift-overlay linker symbols while delivering native out-of-process iOS multi-photo selection.
public struct HubNativePhotoPickerSheet: UIViewControllerRepresentable {
    public let maxSelectionCount: Int
    public let onPickedData: ([Data]) -> Void

    public init(maxSelectionCount: Int = 4, onPickedData: @escaping ([Data]) -> Void) {
        self.maxSelectionCount = max(1, maxSelectionCount)
        self.onPickedData = onPickedData
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(onPickedData: onPickedData)
    }

    public func makeUIViewController(context: Context) -> UIViewController {
        _ = dlopen("/System/Library/Frameworks/PhotosUI.framework/PhotosUI", RTLD_NOW)

        if let configCls = NSClassFromString("PHPickerConfiguration") as? NSObject.Type,
           let filterCls = NSClassFromString("PHPickerFilter") as? NSObject.Type,
           let pickerCls = NSClassFromString("PHPickerViewController") as? NSObject.Type {
            let config = configCls.init()
            config.setValue(maxSelectionCount, forKey: "selectionLimit")

            let filterSel = NSSelectorFromString("imagesFilter")
            if filterCls.responds(to: filterSel),
               let unmanagedFilter = filterCls.perform(filterSel) {
                config.setValue(unmanagedFilter.takeUnretainedValue(), forKey: "filter")
            }

            let allocSel = NSSelectorFromString("alloc")
            let initSel = NSSelectorFromString("initWithConfiguration:")
            if let allocated = pickerCls.perform(allocSel),
               let initMethod = class_getInstanceMethod(pickerCls, initSel) {
                typealias InitFn = @convention(c) (UnsafeMutableRawPointer, Selector, AnyObject) -> Unmanaged<AnyObject>?
                let imp = method_getImplementation(initMethod)
                let fn = unsafeBitCast(imp, to: InitFn.self)
                if let vc = fn(allocated.toOpaque(), initSel, config)?.takeRetainedValue() as? UIViewController {
                    vc.setValue(context.coordinator, forKey: "delegate")
                    return vc
                }
            }
        }

        // Safe UIKit fallback
        let fallback = UIImagePickerController()
        fallback.sourceType = .photoLibrary
        fallback.delegate = context.coordinator
        return fallback
    }

    public func updateUIViewController(_ uiViewController: UIViewController, context: Context) {}

    public final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        private let onPickedData: ([Data]) -> Void

        init(onPickedData: @escaping ([Data]) -> Void) {
            self.onPickedData = onPickedData
        }

        @objc(picker:didFinishPicking:)
        public func picker(_ picker: UIViewController, didFinishPicking results: [NSObject]) {
            picker.dismiss(animated: true)
            guard !results.isEmpty else { return }

            let providers: [NSItemProvider] = results.compactMap { item in
                item.value(forKey: "itemProvider") as? NSItemProvider
            }
            guard !providers.isEmpty else { return }

            let callback = onPickedData
            Task {
                var datas: [Data] = []
                for provider in providers {
                    if let d = await Self.loadImageData(from: provider) {
                        datas.append(d)
                    }
                }
                await MainActor.run {
                    callback(datas)
                }
            }
        }

        public func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            picker.dismiss(animated: true)
        }

        public func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            picker.dismiss(animated: true)
            if let img = info[.originalImage] as? UIImage,
               let jpeg = img.jpegData(compressionQuality: 0.85) {
                onPickedData([jpeg])
            }
        }

        private static func loadImageData(from provider: NSItemProvider) async -> Data? {
            if provider.canLoadObject(ofClass: UIImage.self) {
                return await withCheckedContinuation { cont in
                    _ = provider.loadObject(ofClass: UIImage.self) { object, _ in
                        if let img = object as? UIImage,
                           let data = img.jpegData(compressionQuality: 0.88) {
                            cont.resume(returning: data)
                        } else {
                            cont.resume(returning: nil)
                        }
                    }
                }
            }
            return nil
        }
    }
}
#endif

