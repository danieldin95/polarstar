package api

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCollectNodeTemperature(t *testing.T) {
	sysClass := filepath.Join(t.TempDir(), "class")
	write := func(path, value string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	hwmon := filepath.Join(sysClass, "hwmon", "hwmon0")
	write(filepath.Join(hwmon, "name"), "coretemp")
	write(filepath.Join(hwmon, "temp1_input"), "82000")
	write(filepath.Join(hwmon, "temp1_label"), "Package id 0")
	write(filepath.Join(hwmon, "temp2_input"), "76000")
	write(filepath.Join(hwmon, "temp2_label"), "Core 0")
	write(filepath.Join(hwmon, "temp3_input"), "80000")
	write(filepath.Join(hwmon, "temp3_label"), "Core 1")

	got := collectNodeTemperature(sysClass)
	if got == nil || got.MaxC != 82 || got.PackageC != 82 || got.CoreAvgC != 78 || len(got.Sensors) != 3 {
		t.Fatalf("temperature facts = %+v", got)
	}
	if nil != collectNodeTemperature(filepath.Join(t.TempDir(), "missing")) {
		t.Fatal("missing sysfs must yield nil")
	}
}
