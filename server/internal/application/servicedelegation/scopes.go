package servicedelegation

import "strings"

// ScopeDefinition is display metadata, never an implicit resource/policy approval.
type ScopeDefinition struct {
	Scope       string `json:"scope"`
	Description string `json:"description"`
}

// ScopeCatalog contains options for administrators, without granting any scope.
func ScopeCatalog() []ScopeDefinition {
	return append(MagicDocScopeCatalog(), MagicMeetScopeCatalog()...)
}

func validResourceScopes(audience string, scopes []string) bool {
	if !validScopes(scopes) {
		return false
	}
	for _, scope := range scopes {
		// Canonical audiences accept only their own service's exact names. Custom
		// audiences still cannot bypass validation of a registered scope namespace.
		namespace := strings.ToLower(scope)
		if (audience == "magicdoc-api" || strings.HasPrefix(namespace, "magicdoc.")) && !knownMagicDocScope(scope) {
			return false
		}
		if (audience == "magicmeet-api" || strings.HasPrefix(namespace, "magicmeet.")) && !knownMagicMeetScope(scope) {
			return false
		}
	}
	return true
}
