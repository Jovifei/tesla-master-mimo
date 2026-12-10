package main

import (
	"encoding/base64"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type telemetryConfig struct {
	MQTTURL         string
	MQTTUsername    string
	MQTTPassword    string
	TopicBase       string
	PublicHost      string
	PublicPort      int
	StatusPort      int
	PartnerDomain   string
	CommandProxyURL string
	CACertPath      string
	VINHashKey      []byte
	// GrayVehicleIDs is the optional TELEMETRY_GRAY_VEHICLE_IDS
	// allowlist for gray-release telemetry fields (design §7). It is
	// deliberately not part of the required configuration names.
	GrayVehicleIDs      map[int]bool
	HistoricalPackScope *telemetryHistoricalPackScope
	ShortTripOdometer   bool
	CommandTimeout      time.Duration
	StopDebounce        time.Duration
	EventTTL            time.Duration
}

func loadTelemetryConfig(getenv func(string) string) (*telemetryConfig, error) {
	historicalPackScope, err := parseHistoricalPackScope(
		getenv("TELEMETRY_PACK_HISTORY_USER_ID"), getenv("TELEMETRY_PACK_HISTORY_VEHICLE_ID"))
	if err != nil {
		return nil, err
	}
	shortTripOdometer, err := loadBool(getenv, "TELEMETRY_SHORT_TRIP_ODOMETER", false)
	if err != nil {
		return nil, err
	}
	if shortTripOdometer && historicalPackScope == nil {
		return nil, fmt.Errorf("short trip odometer requires the exact owner and vehicle scope")
	}
	names := []string{
		"TELEMETRY_MQTT_URL", "TELEMETRY_MQTT_USERNAME", "TELEMETRY_MQTT_PASSWORD", "TELEMETRY_MQTT_TOPIC_BASE",
		"TELEMETRY_PUBLIC_HOST", "TELEMETRY_PUBLIC_PORT", "TELEMETRY_COMMAND_PROXY_URL",
		"TELEMETRY_CA_CERT_PATH", "TELEMETRY_VIN_HASH_KEY_BASE64",
	}
	values := make(map[string]string, len(names))
	configured := false
	for _, name := range names {
		values[name] = strings.TrimSpace(getenv(name))
		// Compose mounts this fixed in-container CA path for the API even when
		// the optional Telemetry profile is disabled. It is not an activation
		// signal; any externally supplied Telemetry value is.
		if name != "TELEMETRY_CA_CERT_PATH" {
			configured = configured || values[name] != ""
		}
	}
	if !configured {
		if shortTripOdometer {
			return nil, fmt.Errorf("short trip odometer requires an active telemetry configuration")
		}
		return nil, nil
	}
	missing := make([]string, 0)
	for _, name := range names {
		if values[name] == "" {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("incomplete telemetry configuration; missing %s", strings.Join(missing, ", "))
	}
	mqttURL, err := parseTelemetryMQTTURL(values["TELEMETRY_MQTT_URL"])
	if err != nil {
		return nil, err
	}
	if err := validateTopicBase(values["TELEMETRY_MQTT_TOPIC_BASE"]); err != nil {
		return nil, err
	}
	publicPort, err := strconv.Atoi(values["TELEMETRY_PUBLIC_PORT"])
	if err != nil || publicPort < 1 || publicPort > 65535 {
		return nil, fmt.Errorf("TELEMETRY_PUBLIC_PORT must be between 1 and 65535")
	}
	publicHost, err := normalizeTelemetryHostname(values["TELEMETRY_PUBLIC_HOST"])
	if err != nil {
		return nil, fmt.Errorf("TELEMETRY_PUBLIC_HOST: %w", err)
	}
	commandProxyURL, err := parseTelemetryHTTPURL("TELEMETRY_COMMAND_PROXY_URL", values["TELEMETRY_COMMAND_PROXY_URL"])
	if err != nil {
		return nil, err
	}
	if err := validateTelemetryMountPath("TELEMETRY_CA_CERT_PATH", values["TELEMETRY_CA_CERT_PATH"]); err != nil {
		return nil, err
	}
	key, err := base64.StdEncoding.DecodeString(values["TELEMETRY_VIN_HASH_KEY_BASE64"])
	if err != nil || len(key) != 32 {
		return nil, fmt.Errorf("TELEMETRY_VIN_HASH_KEY_BASE64 must encode exactly 32 bytes")
	}
	grayVehicleIDs, err := parseGrayVehicleIDs(getenv("TELEMETRY_GRAY_VEHICLE_IDS"))
	if err != nil {
		return nil, err
	}
	return &telemetryConfig{
		MQTTURL: mqttURL, MQTTUsername: values["TELEMETRY_MQTT_USERNAME"], MQTTPassword: values["TELEMETRY_MQTT_PASSWORD"],
		TopicBase: strings.Trim(values["TELEMETRY_MQTT_TOPIC_BASE"], "/"), PublicHost: publicHost, PublicPort: publicPort,
		PartnerDomain: publicHost,
		StatusPort:    8080, CommandProxyURL: commandProxyURL, CACertPath: values["TELEMETRY_CA_CERT_PATH"],
		VINHashKey: key, CommandTimeout: 30 * time.Second, StopDebounce: defaultDriveStopDebounce, EventTTL: telemetryEventTTL,
		GrayVehicleIDs: grayVehicleIDs, HistoricalPackScope: historicalPackScope, ShortTripOdometer: shortTripOdometer,
	}, nil
}

type telemetryHistoricalPackScope struct {
	UserID    string
	VehicleID int
}

func parseHistoricalPackScope(userID, vehicleText string) (*telemetryHistoricalPackScope, error) {
	if userID == "" && vehicleText == "" {
		return nil, nil
	}
	if userID == "" || strings.TrimSpace(userID) != userID || vehicleText == "" ||
		strings.TrimSpace(vehicleText) != vehicleText {
		return nil, fmt.Errorf("historical Pack scope must include a valid user and vehicle")
	}
	vehicleID, err := strconv.Atoi(vehicleText)
	if err != nil || vehicleID <= 0 || strconv.Itoa(vehicleID) != vehicleText {
		return nil, fmt.Errorf("historical Pack scope must include a valid user and vehicle")
	}
	return &telemetryHistoricalPackScope{UserID: userID, VehicleID: vehicleID}, nil
}

func parseTelemetryMQTTURL(raw string) (string, error) {
	parsed, err := url.Parse(raw)
	if err != nil || (parsed.Scheme != "mqtt" && parsed.Scheme != "mqtts") || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("TELEMETRY_MQTT_URL must be an mqtt:// or mqtts:// URL without credentials or query")
	}
	return raw, nil
}

func parseTelemetryHTTPURL(name, raw string) (string, error) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("%s must be an absolute HTTPS URL without credentials or query", name)
	}
	return strings.TrimRight(raw, "/"), nil
}

func validateTopicBase(raw string) error {
	base := strings.Trim(raw, "/")
	if base == "" || strings.ContainsAny(base, " #+\t\r\n") {
		return fmt.Errorf("TELEMETRY_MQTT_TOPIC_BASE must be a non-empty MQTT topic without wildcards")
	}
	for _, part := range strings.Split(base, "/") {
		if part == "" || part == "." || part == ".." {
			return fmt.Errorf("TELEMETRY_MQTT_TOPIC_BASE contains an invalid segment")
		}
	}
	return nil
}

func normalizeTelemetryHostname(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.ContainsAny(raw, "/?#:@\t\r\n") {
		return "", fmt.Errorf("must be a hostname without scheme, port, or path")
	}
	return strings.TrimSuffix(raw, "."), nil
}

func validateTelemetryMountPath(name, raw string) error {
	if !strings.HasPrefix(raw, "/") || strings.Contains(raw, "..") || strings.ContainsAny(raw, "\r\n") {
		return fmt.Errorf("%s must be an absolute read-only container mount path", name)
	}
	return nil
}

func telemetryVINHashKeyFromConfig(config *telemetryConfig) []byte {
	if config != nil && len(config.VINHashKey) > 0 {
		return append([]byte(nil), config.VINHashKey...)
	}
	return nil
}
