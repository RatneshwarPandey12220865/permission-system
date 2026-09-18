# Contextual (ABAC) policy, evaluated by OPA *after* the relationship graph has granted access.
# The PDP only asks this policy "is there any contextual reason to deny?" – it can never grant
# access the relationship graph did not.
#
# Input:
#   principal:     { id, type, attributes }
#   resource:      { id, type, attributes }
#   action:        relation being checked, e.g. "can_edit"
#   isAdminAction: true when the model lists the action in adminRelations
#   environment:   { ip, country, time (RFC3339), device: { compliant, managed, osPatchAgeDays } }
package authz

default decision := {"allow": false, "reasons": ["policy produced no decision"]}

decision := {"allow": count(deny) == 0, "reasons": sort([r | some r in deny])}

# ---------------------------------------------------------------------------
# Principal status
# ---------------------------------------------------------------------------
deny contains msg if {
	input.principal.attributes.status in {"suspended", "disabled"}
	msg := sprintf("principal %s is %s", [input.principal.id, input.principal.attributes.status])
}

# ---------------------------------------------------------------------------
# IP range: administrative actions only from the corporate network / VPN
# ---------------------------------------------------------------------------
deny contains msg if {
	input.isAdminAction
	not from_corporate_network
	msg := sprintf("administrative action %q requires the corporate network or VPN (ip=%v)", [input.action, object.get(input.environment, "ip", "unknown")])
}

from_corporate_network if {
	some cidr in data.config.corporate_cidrs
	net.cidr_contains(cidr, input.environment.ip)
}

# ---------------------------------------------------------------------------
# Geo-fencing
# ---------------------------------------------------------------------------
deny contains msg if {
	input.environment.country in data.config.blocked_countries
	msg := sprintf("access from country %s is blocked", [input.environment.country])
}

deny contains msg if {
	allowed := input.resource.attributes.allowed_countries
	country := object.get(input.environment, "country", "unknown")
	not country in allowed
	msg := sprintf("resource %s is geo-fenced to %v (request from %s)", [input.resource.id, allowed, country])
}

# ---------------------------------------------------------------------------
# Device health for sensitive resources
# ---------------------------------------------------------------------------
deny contains msg if {
	input.resource.attributes.sensitivity in data.config.device_check_sensitivities
	not device_healthy
	msg := sprintf("resource %s is %s: requires a managed, compliant device patched within %d days", [input.resource.id, input.resource.attributes.sensitivity, data.config.max_os_patch_age_days])
}

device_healthy if {
	d := input.environment.device
	d.compliant == true
	d.managed == true
	d.osPatchAgeDays <= data.config.max_os_patch_age_days
}

# ---------------------------------------------------------------------------
# Time-of-day restrictions
# ---------------------------------------------------------------------------
deny contains msg if {
	input.resource.attributes.business_hours_only == true
	not within_business_hours
	msg := sprintf("resource %s is only accessible during business hours (%s)", [input.resource.id, data.config.business_hours.description])
}

within_business_hours if {
	ns := time.parse_rfc3339_ns(input.environment.time)
	tz := data.config.business_hours.timezone
	[hour, _, _] := time.clock([ns, tz])
	day := time.weekday([ns, tz])
	day in data.config.business_hours.days
	hour >= data.config.business_hours.start_hour
	hour < data.config.business_hours.end_hour
}
