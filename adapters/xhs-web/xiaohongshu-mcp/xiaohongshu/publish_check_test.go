package xiaohongshu

import (
	"testing"

	"github.com/pkg/errors"
)

func TestAWrappedContentMismatchKeepsItsCode(t *testing.T) {
	err := errors.Wrap(errors.New("PUBLISH_CONTENT_MISMATCH: body"), "小红书发布失败")
	if got := ActivityError(err); got != "PUBLISH_CONTENT_MISMATCH" {
		t.Fatalf("got %s", got)
	}
}
