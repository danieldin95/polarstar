package alert

import (
	"bytes"
	"crypto/tls"
	"fmt"
	"mime"
	"net"
	"net/mail"
	"net/smtp"
	"strings"
	"time"
)

const maxMessageBytes = 128 << 10

func buildMessage(settings Settings, subject, body string) ([]byte, error) {
	from, err := mail.ParseAddress(settings.From)
	if err != nil {
		return nil, fmt.Errorf("parse sender: %w", err)
	}
	to := make([]string, 0, len(settings.Recipients))
	for _, raw := range settings.Recipients {
		address, err := mail.ParseAddress(raw)
		if err != nil {
			return nil, fmt.Errorf("parse recipient: %w", err)
		}
		to = append(to, address.Address)
	}
	if len(to) == 0 {
		return nil, fmt.Errorf("at least one recipient is required")
	}
	subject = strings.Join(strings.Fields(strings.ReplaceAll(strings.ReplaceAll(subject, "\r", " "), "\n", " ")), " ")
	if subject == "" {
		subject = "PolarStar notification"
	}
	body = strings.ReplaceAll(strings.ReplaceAll(body, "\r\n", "\n"), "\r", "\n")
	body = strings.ReplaceAll(body, "\n", "\r\n")
	if len(body) > maxMessageBytes {
		body = body[:maxMessageBytes]
	}
	var message bytes.Buffer
	fmt.Fprintf(&message, "From: %s\r\n", from.String())
	fmt.Fprintf(&message, "To: %s\r\n", strings.Join(to, ", "))
	fmt.Fprintf(&message, "Subject: %s\r\n", mime.QEncoding.Encode("utf-8", subject))
	fmt.Fprintf(&message, "Date: %s\r\n", time.Now().Format(time.RFC1123Z))
	message.WriteString("MIME-Version: 1.0\r\n")
	message.WriteString("Content-Type: text/plain; charset=UTF-8\r\n")
	message.WriteString("Content-Transfer-Encoding: 8bit\r\n")
	message.WriteString("Auto-Submitted: auto-generated\r\n\r\n")
	message.WriteString(body)
	if !strings.HasSuffix(body, "\r\n") {
		message.WriteString("\r\n")
	}
	return message.Bytes(), nil
}

func sendSMTP(settings Settings, password string, raw []byte) error {
	timeout := 15 * time.Second
	conn, err := net.DialTimeout("tcp", smtpAddress(settings.Host, settings.Port), timeout)
	if err != nil {
		return fmt.Errorf("connect SMTP server: %w", err)
	}
	defer conn.Close()
	if err := conn.SetDeadline(time.Now().Add(timeout)); err != nil {
		return fmt.Errorf("set SMTP deadline: %w", err)
	}
	serverName := strings.Trim(settings.Host, "[]")
	tlsConfig := &tls.Config{ServerName: serverName, MinVersion: tls.VersionTLS12}
	var client *smtp.Client
	switch settings.Security {
	case SecurityTLS:
		tlsConn := tls.Client(conn, tlsConfig)
		if err := tlsConn.Handshake(); err != nil {
			return fmt.Errorf("SMTP TLS handshake: %w", err)
		}
		conn = tlsConn
		client, err = smtp.NewClient(conn, serverName)
		if err != nil {
			return fmt.Errorf("read SMTP greeting: %w", err)
		}
	case SecurityStartTLS:
		client, err = smtp.NewClient(conn, serverName)
		if err != nil {
			return fmt.Errorf("read SMTP greeting: %w", err)
		}
		if ok, _ := client.Extension("STARTTLS"); !ok {
			client.Close()
			return fmt.Errorf("SMTP server does not advertise STARTTLS")
		}
		if err := client.StartTLS(tlsConfig); err != nil {
			client.Close()
			return fmt.Errorf("SMTP STARTTLS: %w", err)
		}
	case SecurityNone:
		client, err = smtp.NewClient(conn, serverName)
		if err != nil {
			return fmt.Errorf("read SMTP greeting: %w", err)
		}
	default:
		return fmt.Errorf("unsupported SMTP security mode %q", settings.Security)
	}
	defer client.Close()
	if settings.Username != "" {
		if err := client.Auth(smtp.PlainAuth("", settings.Username, password, serverName)); err != nil {
			return fmt.Errorf("SMTP authentication: %w", err)
		}
	}
	from, err := mail.ParseAddress(settings.From)
	if err != nil {
		return fmt.Errorf("parse sender: %w", err)
	}
	if err := client.Mail(from.Address); err != nil {
		return fmt.Errorf("SMTP sender: %w", err)
	}
	for _, rawRecipient := range settings.Recipients {
		recipient, err := mail.ParseAddress(rawRecipient)
		if err != nil {
			return fmt.Errorf("parse recipient: %w", err)
		}
		if err := client.Rcpt(recipient.Address); err != nil {
			return fmt.Errorf("SMTP recipient: %w", err)
		}
	}
	writer, err := client.Data()
	if err != nil {
		return fmt.Errorf("SMTP DATA: %w", err)
	}
	if _, err := writer.Write(raw); err != nil {
		_ = writer.Close()
		return fmt.Errorf("write SMTP message: %w", err)
	}
	if err := writer.Close(); err != nil {
		return fmt.Errorf("send SMTP message: %w", err)
	}
	_ = client.Quit()
	return nil
}

func formatMessage(settings Settings, notification Notification, occurred time.Time) (string, string) {
	severity := notification.Severity
	if severity == "" {
		severity = "info"
	}
	label := strings.ToUpper(severity)
	if notification.State == StateResolved {
		label = "RESOLVED"
	}
	subject := notification.Subject
	if subject == "" {
		subject = notification.Type
	}
	subject = "[PolarStar][" + label + "] " + subject
	var body strings.Builder
	body.WriteString("PolarStar alert notification\r\n\r\n")
	fmt.Fprintf(&body, "Type: %s\r\n", notification.Type)
	fmt.Fprintf(&body, "State: %s\r\n", notification.State)
	fmt.Fprintf(&body, "Severity: %s\r\n", severity)
	if notification.Node != "" {
		fmt.Fprintf(&body, "Node: %s\r\n", notification.Node)
	}
	if notification.Resource != "" {
		fmt.Fprintf(&body, "Resource: %s\r\n", notification.Resource)
	}
	fmt.Fprintf(&body, "Occurred at: %s\r\n", occurred.UTC().Format(time.RFC3339))
	if notification.Message != "" {
		fmt.Fprintf(&body, "\r\n%s\r\n", strings.ReplaceAll(notification.Message, "\n", "\r\n"))
	}
	if settings.PublicURL != "" {
		fmt.Fprintf(&body, "\r\nDashboard: %s/ui\r\n", settings.PublicURL)
	}
	return subject, body.String()
}
