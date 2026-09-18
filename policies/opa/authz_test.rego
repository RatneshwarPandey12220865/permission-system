package authz_test

import data.authz

base := {
	"principal": {"id": "user:alex", "type": "user", "attributes": {}},
	"resource": {"id": "doc:readme", "type": "doc", "attributes": {}},
	"action": "can_view",
	"isAdminAction": false,
	"environment": {"ip": "203.0.113.7", "country": "US", "time": "2026-09-16T10:00:00Z"},
}

healthy_device := {"compliant": true, "managed": true, "osPatchAgeDays": 3}

test_plain_request_allowed if {
	authz.decision.allow with input as base
}

test_suspended_principal_denied if {
	d := authz.decision with input as object.union(base, {"principal": {"id": "user:eve", "type": "user", "attributes": {"status": "suspended"}}})
	not d.allow
	d.reasons[0] == "principal user:eve is suspended"
}

test_admin_action_outside_vpn_denied if {
	not authz.decision.allow with input as object.union(base, {"action": "can_share", "isAdminAction": true})
}

test_admin_action_inside_vpn_allowed if {
	authz.decision.allow with input as object.union(base, {
		"action": "can_share",
		"isAdminAction": true,
		"environment": {"ip": "10.20.1.5", "country": "US", "time": "2026-09-16T10:00:00Z"},
	})
}

test_admin_action_without_ip_denied if {
	no_ip := {
		"principal": base.principal,
		"resource": base.resource,
		"action": "can_share",
		"isAdminAction": true,
		"environment": {"time": "2026-09-16T10:00:00Z"},
	}
	not authz.decision.allow with input as no_ip
}

test_blocked_country_denied if {
	not authz.decision.allow with input as object.union(base, {"environment": {"ip": "203.0.113.7", "country": "KP", "time": "2026-09-16T10:00:00Z"}})
}

test_geo_fenced_resource if {
	fenced := object.union(base, {"resource": {"id": "doc:eu", "type": "doc", "attributes": {"allowed_countries": ["DE", "FR"]}}})
	not authz.decision.allow with input as fenced
	authz.decision.allow with input as object.union(fenced, {"environment": {"ip": "1.2.3.4", "country": "DE", "time": "2026-09-16T10:00:00Z"}})
}

test_sensitive_resource_requires_healthy_device if {
	sensitive := object.union(base, {"resource": {"id": "database:prod", "type": "database", "attributes": {"sensitivity": "critical"}}})
	not authz.decision.allow with input as sensitive
	authz.decision.allow with input as object.union(sensitive, {"environment": object.union(base.environment, {"device": healthy_device})})
	stale := object.union(healthy_device, {"osPatchAgeDays": 90})
	not authz.decision.allow with input as object.union(sensitive, {"environment": object.union(base.environment, {"device": stale})})
}

test_business_hours if {
	restricted := object.union(base, {"resource": {"id": "doc:payroll", "type": "doc", "attributes": {"business_hours_only": true}}})
	authz.decision.allow with input as restricted # Wednesday 10:00 UTC
	not authz.decision.allow with input as object.union(restricted, {"environment": {"ip": "1.2.3.4", "time": "2026-09-16T22:00:00Z"}})
	not authz.decision.allow with input as object.union(restricted, {"environment": {"ip": "1.2.3.4", "time": "2026-09-19T10:00:00Z"}}) # Saturday
}

test_multiple_reasons_reported if {
	d := authz.decision with input as object.union(base, {
		"isAdminAction": true,
		"principal": {"id": "user:eve", "type": "user", "attributes": {"status": "disabled"}},
	})
	count(d.reasons) == 2
}
