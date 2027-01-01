package metrics

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestReadTemperatureSensors(t *testing.T) {
	dir := t.TempDir()
	sysClass := filepath.Join(dir, "class")
	write := func(path, value string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(sysClass, "hwmon", "hwmon0", "name"), "coretemp\n")
	write(filepath.Join(sysClass, "hwmon", "hwmon0", "temp1_input"), "34000\n")
	write(filepath.Join(sysClass, "hwmon", "hwmon0", "temp1_label"), "Package id 0\n")
	write(filepath.Join(sysClass, "hwmon", "hwmon0", "temp2_input"), "30000\n")
	write(filepath.Join(sysClass, "hwmon", "hwmon0", "temp2_label"), "Core 0\n")
	write(filepath.Join(sysClass, "hwmon", "hwmon0", "temp3_input"), "28000\n")
	write(filepath.Join(sysClass, "hwmon", "hwmon0", "temp3_label"), "Core 1\n")
	write(filepath.Join(sysClass, "hwmon", "hwmon1", "name"), "radeon\n")
	write(filepath.Join(sysClass, "hwmon", "hwmon1", "temp1_input"), "26000\n")
	write(filepath.Join(sysClass, "thermal", "thermal_zone0", "type"), "x86_pkg_temp\n")
	write(filepath.Join(sysClass, "thermal", "thermal_zone0", "temp"), "35000\n")

	reading, ok := ReadTemperature(sysClass)
	if !ok {
		t.Fatal("expected temperature reading")
	}
	if reading.MaxC != 35 || reading.PackageC != 34 || reading.CoreAvgC != 29 || reading.GPUC != 26 {
		t.Fatalf("unexpected reading %+v", reading)
	}
	if len(reading.Sensors) != 5 || reading.Sensors[0].Label != "Package id 0" {
		t.Fatalf("unexpected sensors %+v", reading.Sensors)
	}
	if reading.Sensors[2].Label != "Core 1" || reading.Sensors[3].Chip != "thermal" || reading.Sensors[4].Chip != "radeon" {
		t.Fatalf("sensor order %+v", reading.Sensors)
	}
}

func TestReadTemperatureUnavailable(t *testing.T) {
	if _, ok := ReadTemperature(t.TempDir()); ok {
		t.Fatal("missing sensors must be unavailable")
	}
	dir := t.TempDir()
	sysClass := filepath.Join(dir, "class")
	path := filepath.Join(sysClass, "thermal", "thermal_zone0", "temp")
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("not-a-number"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, ok := ReadTemperature(sysClass); ok {
		t.Fatal("invalid sensor value must be ignored")
	}
}

func TestHostTemperatureSample(t *testing.T) {
	dir := t.TempDir()
	sysClass := filepath.Join(dir, "class")
	netRoot := filepath.Join(sysClass, "net")
	hwmon := filepath.Join(sysClass, "hwmon", "hwmon0")
	if err := os.MkdirAll(hwmon, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hwmon, "name"), []byte("coretemp\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hwmon, "temp1_input"), []byte("46000\n"), 0600); err != nil {
		t.Fatal(err)
	}
	cur := counters(filepath.Join(dir, "stat"), netRoot, filepath.Join(dir, "block"))
	if cur.temp != 46 {
		t.Fatalf("temperature = %v, want 46", cur.temp)
	}
	cur.at = time.Unix(1800000000, 0)
	prev := cur
	prev.at = cur.at.Add(-HostInterval)
	p := cur.point(prev, filepath.Join(dir, "meminfo"), HostInterval)
	if p.Temp != 46 {
		t.Fatalf("point temperature = %v, want 46", p.Temp)
	}

	missing := counters(filepath.Join(dir, "stat"), filepath.Join(dir, "missing", "net"), filepath.Join(dir, "block"))
	if missing.temp != -1 {
		t.Fatalf("missing temperature = %v, want -1", missing.temp)
	}
}
