package schema

import "fmt"

const (
	EnvironmentDataDisksCapability = "environment-data-disks"
	MaxEnvironmentDataDisks        = 8
	MaxEnvironmentDiskGiB          = 16384
)

// EnvironmentDataDisk is always a new blank image in the guest's datastore.
// A request cannot select host devices, backing files or existing volumes.
type EnvironmentDataDisk struct {
	SizeGiB int `json:"sizeGiB"`
}

func ValidateEnvironmentDataDisks(disks []EnvironmentDataDisk) error {
	if len(disks) > MaxEnvironmentDataDisks {
		return fmt.Errorf("at most %d data disks per instance", MaxEnvironmentDataDisks)
	}
	for i, d := range disks {
		if d.SizeGiB < 1 || d.SizeGiB > MaxEnvironmentDiskGiB {
			return fmt.Errorf("dataDisks[%d].sizeGiB must be between 1 and %d", i, MaxEnvironmentDiskGiB)
		}
	}
	return nil
}
