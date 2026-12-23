import Foundation

enum HostClientError: Error, LocalizedError {
    case invalidURL
    case missingHostToken
    case httpStatus(Int, String)
    case decodingFailed
    case network(Error)

    var errorDescription: String? {
        switch self {
        case .invalidURL:
            return "Invalid local AirBridge server URL."
        case .missingHostToken:
            return "Host runtime token was not found. Make sure AirBridge is running locally."
        case .httpStatus(let code, let message):
            return message.isEmpty ? "Server responded with HTTP \(code)." : message
        case .decodingFailed:
            return "Unexpected response from AirBridge server."
        case .network(let err):
            return err.localizedDescription
        }
    }
}

final class HostRuntimeClient {
    private let session: URLSession
    private let appDataDir: URL
    private(set) var port: Int

    init(port: Int, appDataDir: URL = RuntimeConfig.appDataDirectory()) {
        self.port = port
        self.appDataDir = appDataDir
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 4.0
        config.timeoutIntervalForResource = 15.0
        config.waitsForConnectivity = false
        self.session = URLSession(configuration: config)
    }

    func updatePort(_ newPort: Int) {
        if (1...65535).contains(newPort) {
            self.port = newPort
        }
    }

    var localBaseURL: URL {
        return URL(string: "http://127.0.0.1:\(port)")!
    }

    func currentHostToken() -> String? {
        return RuntimeConfig.readHostToken(port: port, appDataDir: appDataDir)?.token
    }

    private func buildRequest(
        path: String,
        method: String = "GET",
        requireHostToken: Bool = false,
        jsonBody: [String: Any]? = nil
    ) throws -> URLRequest {
        guard let url = URL(string: "http://127.0.0.1:\(port)\(path)") else {
            throw HostClientError.invalidURL
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")

        if let token = currentHostToken() {
            request.setValue(token, forHTTPHeaderField: "x-airbridge-host-token")
        } else if requireHostToken {
            throw HostClientError.missingHostToken
        }

        if let body = jsonBody {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body, options: [])
        }
        return request
    }

    private func execute<T: Decodable>(
        request: URLRequest,
        completion: @escaping (Result<T, HostClientError>) -> Void
    ) {
        let task = session.dataTask(with: request) { data, response, error in
            if let error = error {
                completion(.failure(.network(error)))
                return
            }
            guard let http = response as? HTTPURLResponse else {
                completion(.failure(.decodingFailed))
                return
            }
            let payload = data ?? Data()
            if !(200...299).contains(http.statusCode) {
                var serverMessage = ""
                if let obj = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
                   let msg = obj["error"] as? String {
                    serverMessage = msg
                }
                completion(.failure(.httpStatus(http.statusCode, serverMessage)))
                return
            }
            do {
                let decoded = try JSONDecoder().decode(T.self, from: payload)
                completion(.success(decoded))
            } catch {
                completion(.failure(.decodingFailed))
            }
        }
        task.resume()
    }

    func fetchInfo(completion: @escaping (Result<ServerInfoResponse, HostClientError>) -> Void) {
        do {
            let request = try buildRequest(path: "/api/info", method: "GET", requireHostToken: false)
            execute(request: request, completion: completion)
        } catch let err as HostClientError {
            completion(.failure(err))
        } catch {
            completion(.failure(.network(error)))
        }
    }

    func fetchInfoSync(timeout: TimeInterval = 1.5) -> ServerInfoResponse? {
        let semaphore = DispatchSemaphore(value: 0)
        var resultInfo: ServerInfoResponse?
        fetchInfo { result in
            if case .success(let info) = result {
                resultInfo = info
            }
            semaphore.signal()
        }
        _ = semaphore.wait(timeout: .now() + timeout)
        return resultInfo
    }

    func fetchAutostartStatus(completion: @escaping (Result<AutostartStatusResponse, HostClientError>) -> Void) {
        do {
            let request = try buildRequest(path: "/api/network-settings/autostart", method: "GET", requireHostToken: true)
            execute(request: request, completion: completion)
        } catch let err as HostClientError {
            completion(.failure(err))
        } catch {
            completion(.failure(.network(error)))
        }
    }

    func setAutostart(enabled: Bool, completion: @escaping (Result<AutostartStatusResponse, HostClientError>) -> Void) {
        do {
            let request = try buildRequest(
                path: "/api/network-settings/autostart",
                method: "POST",
                requireHostToken: true,
                jsonBody: ["enabled": enabled]
            )
            execute(request: request, completion: completion)
        } catch let err as HostClientError {
            completion(.failure(err))
        } catch {
            completion(.failure(.network(error)))
        }
    }

    func restartServer(completion: @escaping (Result<RestartServerResponse, HostClientError>) -> Void) {
        do {
            let request = try buildRequest(
                path: "/api/network-settings/restart",
                method: "POST",
                requireHostToken: true,
                jsonBody: [:]
            )
            execute(request: request, completion: completion)
        } catch let err as HostClientError {
            completion(.failure(err))
        } catch {
            completion(.failure(.network(error)))
        }
    }

    func stopServer(completion: @escaping (Result<StopServerResponse, HostClientError>) -> Void) {
        do {
            let request = try buildRequest(
                path: "/api/network-settings/stop",
                method: "POST",
                requireHostToken: true,
                jsonBody: [:]
            )
            execute(request: request, completion: completion)
        } catch let err as HostClientError {
            completion(.failure(err))
        } catch {
            completion(.failure(.network(error)))
        }
    }

    func stageFiles(paths: [String], completion: @escaping (Result<HostStageResponse, HostClientError>) -> Void) {
        do {
            let request = try buildRequest(
                path: "/api/host/stage",
                method: "POST",
                requireHostToken: true,
                jsonBody: ["paths": paths]
            )
            execute(request: request, completion: completion)
        } catch let err as HostClientError {
            completion(.failure(err))
        } catch {
            completion(.failure(.network(error)))
        }
    }
}
