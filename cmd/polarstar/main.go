// Command polarstar is the standalone cluster management plane. It serves only
// the manager API and its own dashboard on port 10011; it does not touch
// libvirt, storage, networking or the node data stores.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/danieldin95/lightstar/pkg/alert"
	"github.com/danieldin95/lightstar/pkg/http"
	"github.com/danieldin95/lightstar/pkg/http/api"
	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/danieldin95/lightstar/pkg/task"
)

func env(key, def string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return def
}

func main() {
	openlanOp := flag.String("openlan", "", "local OpenLAN operation: status, plan or apply")

	listen := flag.String("listen", env("LIGHTSTAR_LISTEN", "0.0.0.0:10011"), "the address the PolarStar dashboard listens on.")
	conf := flag.String("conf", env("LIGHTSTAR_CONF", "/etc/polarstar"), "the directory configuration on")
	staticDir := flag.String("static:dir", env("LIGHTSTAR_STATIC", "/var/lightstar/static"), "the directory to serve files from.")
	crtDir := flag.String("crt:dir", env("LIGHTSTAR_CRT", "/var/lightstar/cert"), "the directory X509 certificate file on.")
	level := flag.Int("log:level", 2, "logger level")
	clusterCA := flag.String("cluster:ca", env("LIGHTSTAR_CLUSTER_CA", ""), "CA file used to verify node certificates.")
	clusterInsecure := flag.Bool("cluster:insecure", false, "skip TLS verification for remote nodes (lab only).")
	clusterProbe := flag.Duration("cluster:probe", 30*time.Second, "interval between node probes.")
	janitorInterval := flag.Duration("janitor", 30*time.Second, "interval between expiry sweeps for managed environments; 0 disables the janitor.")
	flag.Parse()

	libstar.Init("", *level)
	if *openlanOp != "" {
		api.SetLocalNodeEnabled(false)
		api.SetClusterTLS(*clusterCA, *clusterInsecure)
		if *openlanOp != "status" {
			if _, err := os.Stat(*conf + "/cluster/nodes.json"); err != nil {
				fmt.Fprintln(os.Stderr, "missing PolarStar registry")
				os.Exit(1)
			}
		}
		if err := service.SERVICE.Cluster.Load(*conf + "/cluster"); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		state, err := api.RunHostOpenLAN(*openlanOp)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		_ = json.NewEncoder(os.Stdout).Encode(state)
		return
	}
	fmt.Printf("%s %s %s\n", libstar.Version, libstar.Date, libstar.Commit)
	if err := service.SERVICE.Load(*conf); err != nil {
		libstar.Error("load configuration: %v", err)
		os.Exit(1)
	}
	if err := alert.Init(service.SERVICE.Cluster.Dir + "/alerts"); err != nil {
		libstar.Warn("alert email notifications disabled: %v", err)
	}
	// Cluster task records (ct-) survive a manager restart so the UI can show
	// interrupted operations instead of losing them.
	task.Init(*conf+"/tasks.json", 1000)
	// A standalone PolarStar has no local hypervisor: only registered remote
	// nodes are aggregated.
	api.SetLocalNodeEnabled(false)
	api.SetClusterTLS(*clusterCA, *clusterInsecure)
	api.SetClusterProbeInterval(*clusterProbe)

	server := http.NewClusterServer(*listen, *staticDir, *conf+"/auth.json")
	if _, err := os.Stat(*crtDir); err == nil {
		server.SetCert(*crtDir+"/key", *crtDir+"/crt")
	}
	if err := api.StartBootstrapSchedules(*conf); err != nil {
		libstar.Warn("bootstrap schedules disabled: %v", err)
	}
	api.StartDashboardCache()
	// Reclaim managed environments whose TTL passed; a zero interval keeps it
	// off. The manager owns the environment lifetime, the node owns the guest.
	api.StartClusterJanitor(*janitorInterval)
	go api.StartClusterProbe()
	// The standalone manager has no node service loop. Persist dirty audit
	// records on the service ticker and flush the last batch on shutdown.
	saveHistory := func() {
		if err := service.SERVICE.History.Save(); err != nil {
			libstar.Error("save audit history: %v", err)
		}
	}
	go func() {
		for range service.SERVICE.Ticker.C {
			saveHistory()
		}
	}()
	go server.Start()
	libstar.SdNotify()
	libstar.Wait()
	saveHistory()
}
