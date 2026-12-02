import CryptoKit
import ImageIO
import SwiftUI
import UIKit

private struct ShowroomCredit: Decodable {
    let key: String
    let name: String
    let author: String
    let license: String
    let url: URL
    let licenseUrl: URL
    let changes: String

    static func forVariant(_ variant: ShowroomVariant) -> ShowroomCredit? {
        guard let url = Bundle.main.url(forResource: "showroom-credits", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let credits = try? JSONDecoder().decode([ShowroomCredit].self, from: data) else { return nil }
        return credits.first { $0.key == variant.rawValue }
    }
}

private enum ShowroomVariant: String, CaseIterable, Identifiable {
    case model3 = "m3"
    case model3Highland = "m3h"
    case model3Performance = "m3hp"
    case modelY = "my"
    case modelYStandard = "myjs"
    case modelYPremium = "myj"
    case modelYPerformance = "myjp"
    case modelS = "ms"
    case modelX = "mx"
    case modelYL = "myl"
    case cybertruck = "ct"
    case modelSRefresh = "msr"
    case modelXRefresh = "mxr"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .model3: return L10n.string("showroom.model3.legacy")
        case .model3Highland: return L10n.string("showroom.model3.refresh")
        case .model3Performance: return L10n.string("showroom.model3.performance")
        case .modelY: return L10n.string("showroom.modely.legacy")
        case .modelYStandard: return L10n.string("showroom.modely.standard")
        case .modelYPremium: return L10n.string("showroom.modely.premium")
        case .modelYPerformance: return L10n.string("showroom.modely.performance")
        case .modelS: return L10n.string("showroom.models.legacy")
        case .modelX: return L10n.string("showroom.modelx.legacy")
        case .modelYL: return "Model Y L"
        case .cybertruck: return "Cybertruck"
        case .modelSRefresh: return L10n.string("showroom.models.refresh")
        case .modelXRefresh: return L10n.string("showroom.modelx.refresh")
        }
    }

    static func inferred(from car: Car) -> ShowroomVariant? {
        let model = car.model.uppercased().filter { $0.isLetter || $0.isNumber }
        let wheel = car.wheel.lowercased().filter { $0.isLetter || $0.isNumber }
        if model == "CT" || model == "CYBERTRUCK" { return .cybertruck }
        if model == "YL" || model == "MODELYL" { return .modelYL }
        if model == "3" || model == "MODEL3" {
            if ["w38b", "w39b", "w32d", "w32p", "aero18", "pinwheel18", "sport19", "stiletto19"].contains(wheel) {
                return .model3
            }
            if wheel == "w30p" { return .model3Performance }
            if ["w38a", "photon18", "nova19", "helix19"].contains(wheel) { return .model3Highland }
        }
        if model == "Y" || model == "MODELY" {
            if ["wy19b", "wy18b", "wy20p", "gemini19", "induction20", "pinwheel18"].contains(wheel) {
                return .modelY
            }
            if wheel == "wy21a" { return .modelYPerformance }
            if ["wy18p", "photon18"].contains(wheel) { return .modelYStandard }
            if ["wy20a", "helix20"].contains(wheel) { return .modelYPremium }
            if ["wy19p", "crossflow19"].contains(wheel) {
                switch car.trim.uppercased() {
                case "50": return .modelYStandard
                case "74", "74D": return .modelYPremium
                default: break
                }
            }
        }
        return nil
    }

    private static let images: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 3
        return cache
    }()

    func image(reference: Bool) -> UIImage? {
        let cacheKey = "\(rawValue)-\(reference)" as NSString
        if let cached = Self.images.object(forKey: cacheKey) { return cached }
        let subdirectory = reference ? "showroom-references" : nil
        guard let url = Bundle.main.url(forResource: rawValue, withExtension: "webp", subdirectory: subdirectory),
              let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        let decoded = UIImage(cgImage: image)
        Self.images.setObject(decoded, forKey: cacheKey)
        return decoded
    }
}

struct VehicleShowroomCard: View {
    let car: Car
    @EnvironmentObject private var state: AppState
    @State private var selected: ShowroomVariant?
    @State private var loadedScope: String?
    @State private var showCredits = false
    @State private var showReference = false

    private var scopeKey: String? {
        let source: String
        if state.isMockMode {
            source = "mock"
        } else {
            guard !state.serverURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            source = "\(state.activeInstanceID ?? "")|\(state.serverURL)"
        }
        let identity = "\(source)|\(car.id)|\(car.vin)"
        let digest = SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
        return "matelink.showroom.\(digest)"
    }

    private var variant: ShowroomVariant? {
        (scopeKey != nil && scopeKey == loadedScope ? selected : nil) ?? ShowroomVariant.inferred(from: car)
    }

    private var displayedImage: (image: UIImage, isReference: Bool)? {
        guard let variant else { return nil }
        if let image = variant.image(reference: showReference) { return (image, showReference) }
        if let image = variant.image(reference: !showReference) { return (image, !showReference) }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let variant, let displayedImage {
                Image(uiImage: displayedImage.image)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .accessibilityLabel(Text(variant.title))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
            } else {
                Text(L10n.string(variant == nil ? "showroom.choose_hint" : "showroom.image_unavailable"))
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 90)
            }
            HStack {
                VStack(alignment: .leading, spacing: 3) {
                    Text(variant?.title ?? L10n.string("showroom.no_selection"))
                        .font(.subheadline.weight(.semibold))
                    Text("showroom.example")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    if let displayedImage, displayedImage.isReference != showReference {
                        Text(L10n.string(displayedImage.isReference ? "showroom.fallback_reference" : "showroom.fallback_render"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Menu {
                    Button("showroom.automatic") {
                        if let scopeKey { UserDefaults.standard.removeObject(forKey: scopeKey) }
                        selected = nil
                    }
                    ForEach(ShowroomVariant.allCases) { option in
                        Button {
                            selected = option
                            if let scopeKey {
                                loadedScope = scopeKey
                                UserDefaults.standard.set(option.rawValue, forKey: scopeKey)
                            }
                        } label: {
                            if option == variant {
                                Label(option.title, systemImage: "checkmark")
                            } else {
                                Text(option.title)
                            }
                        }
                    }
                } label: {
                    Label("showroom.choose", systemImage: "slider.horizontal.3")
                        .font(.subheadline)
                }
                .disabled(scopeKey == nil)
            }
            if let displayedImage {
                Button(L10n.string(displayedImage.isReference ? "showroom.show_render" : "showroom.show_reference")) {
                    showReference = !displayedImage.isReference
                }
                .font(.caption)
            }
            if variant != nil {
                Button("showroom.credits") { showCredits = true }
                    .font(.caption)
            }
        }
        .padding(.horizontal)
        .onAppear(perform: loadSelection)
        .onChange(of: scopeKey) { _ in loadSelection() }
        .sheet(isPresented: $showCredits) {
            NavigationStack {
                if let variant, let credit = ShowroomCredit.forVariant(variant) {
                    Form {
                        LabeledContent("showroom.credit_name", value: credit.name)
                        LabeledContent("showroom.credit_author", value: credit.author)
                        LabeledContent("showroom.credit_license", value: credit.license)
                        LabeledContent("showroom.credit_changes", value: credit.changes)
                        Link("showroom.credit_source", destination: credit.url)
                        Link("showroom.credit_license_link", destination: credit.licenseUrl)
                    }
                    .navigationTitle("showroom.credits")
                } else {
                    Text("showroom.credit_unavailable")
                        .navigationTitle("showroom.credits")
                }
            }
        }
    }

    private func loadSelection() {
        loadedScope = scopeKey
        guard let scopeKey, let value = UserDefaults.standard.string(forKey: scopeKey) else {
            selected = nil
            return
        }
        selected = ShowroomVariant(rawValue: value)
    }
}
