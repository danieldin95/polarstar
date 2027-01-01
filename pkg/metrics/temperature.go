package metrics

import (
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// TemperatureSensor is one readable hardware temperature sensor.
type TemperatureSensor struct {
	Chip  string  `json:"chip"`
	Label string  `json:"label"`
	TempC float64 `json:"tempC"`
}

// TemperatureReading summarizes host temperature sensors for dashboards and
// alerts. Unavailable readings are omitted instead of being reported as zero.
type TemperatureReading struct {
	MaxC     float64             `json:"maxC"`
	PackageC float64             `json:"packageC,omitempty"`
	CoreAvgC float64             `json:"coreAvgC,omitempty"`
	GPUC     float64             `json:"gpuC,omitempty"`
	Sensors  []TemperatureSensor `json:"sensors,omitempty"`
}

// ReadTemperature reads Linux hwmon and thermal-zone sensors below sysClass
// (normally /sys/class). It returns ok=false when no usable sensor is found.
func ReadTemperature(sysClass string) (TemperatureReading, bool) {
	if sysClass == "" {
		sysClass = "/sys/class"
	}
	sensors := make([]TemperatureSensor, 0, 8)
	seen := make(map[string]bool)
	add := func(chip, label string, temp float64) {
		label = strings.TrimSpace(label)
		if label == "" {
			label = chip
		}
		key := chip + "\x00" + label
		if seen[key] {
			return
		}
		seen[key] = true
		sensors = append(sensors, TemperatureSensor{Chip: chip, Label: label, TempC: temp})
	}

	hwmons, _ := filepath.Glob(filepath.Join(sysClass, "hwmon", "hwmon*"))
	sort.Strings(hwmons)
	for _, dir := range hwmons {
		chip := readTrimmedFile(filepath.Join(dir, "name"))
		if chip == "" {
			chip = filepath.Base(dir)
		}
		inputs, _ := filepath.Glob(filepath.Join(dir, "temp*_input"))
		sort.Strings(inputs)
		for _, input := range inputs {
			temp, ok := parseTemperature(readTrimmedFile(input))
			if !ok {
				continue
			}
			base := strings.TrimSuffix(input, "_input")
			label := readTrimmedFile(base + "_label")
			if label == "" {
				label = strings.TrimSuffix(filepath.Base(input), "_input")
			}
			add(chip, label, temp)
		}
	}

	zones, _ := filepath.Glob(filepath.Join(sysClass, "thermal", "thermal_zone*"))
	sort.Strings(zones)
	for _, zone := range zones {
		zoneType := readTrimmedFile(filepath.Join(zone, "type"))
		temp, ok := parseTemperature(readTrimmedFile(filepath.Join(zone, "temp")))
		if !ok || zoneType == "" {
			continue
		}
		add("thermal", zoneType, temp)
	}

	if len(sensors) == 0 {
		return TemperatureReading{}, false
	}
	sort.SliceStable(sensors, func(i, j int) bool {
		ri, rj := temperatureChipRank(sensors[i].Chip), temperatureChipRank(sensors[j].Chip)
		if ri != rj {
			return ri < rj
		}
		li, lj := temperatureLabelRank(sensors[i]), temperatureLabelRank(sensors[j])
		if li != lj {
			return li < lj
		}
		if sensors[i].Chip != sensors[j].Chip {
			return sensors[i].Chip < sensors[j].Chip
		}
		return strings.ToLower(sensors[i].Label) < strings.ToLower(sensors[j].Label)
	})

	out := TemperatureReading{Sensors: sensors}
	var coreSum float64
	var coreCount int
	for _, sensor := range sensors {
		out.MaxC = math.Max(out.MaxC, sensor.TempC)
		lower := strings.ToLower(sensor.Label)
		if out.PackageC == 0 &&
			((sensor.Chip == "coretemp" && strings.HasPrefix(lower, "package")) ||
				strings.Contains(lower, "x86_pkg_temp")) {
			out.PackageC = sensor.TempC
		}
		if out.GPUC == 0 && (sensor.Chip == "radeon" || sensor.Chip == "amdgpu" || sensor.Chip == "nouveau") {
			out.GPUC = sensor.TempC
		}
		if sensor.Chip == "coretemp" && strings.HasPrefix(lower, "core") {
			coreSum += sensor.TempC
			coreCount++
		}
	}
	if coreCount > 0 {
		out.CoreAvgC = roundTemperature(coreSum / float64(coreCount))
	}
	out.MaxC = roundTemperature(out.MaxC)
	return out, true
}

func readTrimmedFile(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func parseTemperature(raw string) (float64, bool) {
	value, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, false
	}
	// Linux sysfs normally reports millidegrees Celsius.
	if math.Abs(value) > 200 {
		value /= 1000
	}
	if value < -50 || value > 200 {
		return 0, false
	}
	return roundTemperature(value), true
}

func roundTemperature(value float64) float64 {
	return math.Round(value*10) / 10
}

func temperatureChipRank(chip string) int {
	switch chip {
	case "coretemp":
		return 0
	case "thermal":
		return 1
	case "radeon", "amdgpu", "nouveau":
		return 2
	default:
		return 9
	}
}

func temperatureLabelRank(sensor TemperatureSensor) int {
	lower := strings.ToLower(sensor.Label)
	if strings.HasPrefix(lower, "package") {
		return 0
	}
	if strings.HasPrefix(lower, "core") {
		digits := strings.Map(func(r rune) rune {
			if r >= '0' && r <= '9' {
				return r
			}
			return -1
		}, lower)
		if number, err := strconv.Atoi(digits); err == nil {
			return 1 + number
		}
		return 1
	}
	return 99
}
