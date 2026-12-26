package http

import (
	"github.com/danieldin95/lightstar/pkg/compute"
	"github.com/danieldin95/lightstar/pkg/http/api"
	"github.com/danieldin95/lightstar/pkg/libstar"
	"github.com/danieldin95/lightstar/pkg/schema"
	"github.com/danieldin95/lightstar/pkg/service"
	"github.com/gorilla/mux"
	"io/ioutil"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type UI struct {
}

func (ui UI) Router(router *mux.Router) {
	router.HandleFunc("/", ui.Index)
	router.HandleFunc("/ui", ui.Home)
	router.HandleFunc("/ui/", ui.Index)
	router.HandleFunc("/ui/index", ui.Index)
	router.HandleFunc("/ui/console", ui.Console)
	router.HandleFunc("/ui/lite", ui.Lite)
}

func (ui UI) Index(w http.ResponseWriter, r *http.Request) {
	http.Redirect(w, r, "/ui", http.StatusTemporaryRedirect)
}

func (ui UI) Home(w http.ResponseWriter, r *http.Request) {
	// The page loads the module graph from /static; revalidate it so a
	// Dashboard upgrade is visible on the next load.
	w.Header().Set("Cache-Control", "no-cache")
	index := schema.Index{}
	index.User, _ = api.GetUser(r)
	index.User = service.PublicUser(index.User)
	index.Version = schema.NewVersion()
	index.Hyper = compute.NewHyper()
	file := api.GetFile("ui/index.html")
	if err := api.ParseFiles(w, file, index); err != nil {
		libstar.Error("UI.Home %s", err)
	}
}

func (ui UI) Console(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-cache")
	uuid := api.GetQueryOne(r, "id")
	if uuid == "" {
		http.Error(w, "Not found instance", http.StatusNotFound)
		return
	}
	file := api.GetFile("ui/console.html")
	// The console page uses the same noVNC shell on both listeners; the flag
	// keeps the node's brand (title and favicon) when the node serves it.
	data := consolePage(w, false)
	if err := api.ParseFiles(w, file, data); err != nil {
		libstar.Error("UI.Console %s", err)
	}
}

func (ui UI) Lite(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-cache")
	uuid := api.GetQueryOne(r, "id")
	if uuid == "" {
		http.Error(w, "Not found instance", http.StatusNotFound)
		return
	}
	file := api.GetFile("ui/lite.html")
	if err := api.ParseFiles(w, file, consolePage(w, false)); err != nil {
		libstar.Error("UI.Lite %s", err)
	}
}

func (ui UI) Hi(w http.ResponseWriter, r *http.Request) {
	id, _ := api.GetArg(r, "id")

	defer r.Body.Close()
	body, err := ioutil.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	libstar.Info("UI.Hi id: %s, body: %s", id, body)
	api.ResponseJson(w, nil)
}

type Login struct{ limiter *loginLimiter }

func (l Login) Router(router *mux.Router) {
	l.limiter = &loginLimiter{}
	router.HandleFunc("/ui/login", l.Login).Methods("GET", "HEAD", "POST")
}

func (l Login) Login(w http.ResponseWriter, r *http.Request) {
	loginPage(w, r, false, l.limiter)
}

// PolarStarLogin is the cluster manager's login page: same session handling,
// its own brand and shell.
func (l PolarStarLogin) Login(w http.ResponseWriter, r *http.Request) {
	loginPage(w, r, true, l.limiter)
}

func loginPage(w http.ResponseWriter, r *http.Request, manager bool, limiter *loginLimiter) {
	w.Header().Set("Cache-Control", "no-cache")
	data := struct {
		Error string
	}{}
	if r.Method == "POST" {
		r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
		if err := r.ParseForm(); err != nil {
			http.Error(w, "Invalid login form", http.StatusBadRequest)
			return
		}
		name := r.PostFormValue("name")
		pass := r.PostFormValue("password")
		next := r.PostFormValue("next")
		// An API token may be posted in the dedicated field used by the token
		// login mode, or as a password that carries the token prefix.
		value := strings.TrimSpace(r.PostFormValue("token"))
		tokenLogin := value != "" || strings.HasPrefix(pass, service.TokenPlainPrefix)
		if tokenLogin && value == "" {
			value = pass
		}
		var (
			user  schema.User
			ident schema.Token
			ok    bool
		)
		account := name
		if tokenLogin || len(account) > 256 {
			account = ""
		}
		if limiter != nil {
			finish, retry := limiter.reserve(r.RemoteAddr, account, time.Now())
			if retry > 0 {
				w.Header().Set("Retry-After", strconv.Itoa(int((retry+time.Second-1)/time.Second)))
				w.Header().Set("Cache-Control", "no-store")
				http.Error(w, "Too many failed login attempts. Please try again later.", http.StatusTooManyRequests)
				return
			}
			defer func() { finish(ok) }()
		}
		if tokenLogin {
			user, ident, ok = api.AuthenticateRequestToken(r, value)
			ok = ok && service.ValidateTokenScopesForRole(ident.Scopes, manager) == nil
		} else {
			user, ok = api.RequestService(r).Users.Authenticate(name, pass)
		}
		if ok {
			token, err := service.NewToken()
			if err != nil {
				auditAccess(user, r, http.StatusInternalServerError, "auth.login", user.Name, "cannot create session")
				http.Error(w, "cannot create session", http.StatusInternalServerError)
				return
			}
			if err := api.ClearSession(w, r); err != nil {
				auditAccess(user, r, http.StatusInternalServerError, "auth.login", user.Name, "cannot revoke session")
				http.Error(w, "cannot revoke session", http.StatusInternalServerError)
				return
			}
			sess := &schema.Session{
				Uuid:        token,
				User:        user.Name,
				AuthVersion: user.AuthVersion,
				Expires:     time.Now().Add(8 * time.Hour).Format(time.RFC3339),
				Token:       ident.Name,
			}
			if ident.Name != "" {
				sess.TokenId = ident.Id
				sess.Scopes = append([]string{}, ident.Scopes...)
			}
			user.Session = sess.Uuid // using newer session
			api.RequestService(r).Session.Add(sess)
			if err := api.RequestService(r).Session.Save(); err != nil {
				api.RequestService(r).Session.Del(sess.Uuid)
				auditAccess(user, r, http.StatusInternalServerError, "auth.login", user.Name, "cannot save session")
				http.Error(w, "cannot save session", http.StatusInternalServerError)
				return
			}
			his := auditWithActor(user, schema.History{
				Date:   time.Now().Format(time.RFC3339),
				Method: r.Method,
				Url:    r.URL.Path,
				Client: r.RemoteAddr,
				Result: "success",
				Status: http.StatusOK,
				Action: "auth.login",
				Target: user.Name,
			})
			api.RequestService(r).History.Add(his)
			api.UpdateCookie(w, r, user)
			http.Redirect(w, r, "/ui#"+next, http.StatusMovedPermanently)
			return
		}
		if tokenLogin {
			data.Error = "Invalid access token."
			name = "" // No verified identity. Never log token form input.
		} else {
			data.Error = "Invalid username or password."
		}
		api.RequestService(r).History.Add(&schema.History{
			User:   auditResult(name),
			Date:   time.Now().Format(time.RFC3339),
			Method: r.Method,
			Url:    r.URL.Path,
			Client: r.RemoteAddr,
			Result: "invalid credentials",
			Status: http.StatusUnauthorized,
			Action: "auth.login",
			Target: auditResult(name),
		})
	}
	if r.Method == http.MethodGet {
		user, ok := api.GetUser(r)
		if err := api.ClearSession(w, r); err != nil {
			auditAccess(user, r, http.StatusInternalServerError, "auth.logout", user.Name, "cannot revoke session")
			http.Error(w, "cannot revoke session", http.StatusInternalServerError)
			return
		}
		if ok {
			auditAccess(user, r, http.StatusOK, "auth.logout", user.Name, "success")
		}
	}
	templateFile := "ui/login.html"
	if manager {
		templateFile = "ui/polarstar-login.html"
	}
	file := api.GetFile(templateFile)
	if err := api.ParseFiles(w, file, data); err != nil {
		libstar.Error("Login.Instance %s", err)
	}
}
