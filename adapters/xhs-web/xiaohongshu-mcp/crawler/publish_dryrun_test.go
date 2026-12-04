package crawler

import (
	"encoding/json"
	"strings"
	"testing"
)

// The session decodes strictly: a dry run must be a known field (an older
// build refuses it, so a rehearsal never runs as a real post).
func TestPublishRequestDecodesADryRunStrictly(t *testing.T) {
	dec := json.NewDecoder(strings.NewReader(`{"title":"t","content":"c","images":["a.jpg"],"dry_run":true}`))
	dec.DisallowUnknownFields()
	var r PublishRequest
	if err := dec.Decode(&r); err != nil || !r.DryRun {
		t.Fatalf("dry run not decoded: %v %+v", err, r)
	}
}
