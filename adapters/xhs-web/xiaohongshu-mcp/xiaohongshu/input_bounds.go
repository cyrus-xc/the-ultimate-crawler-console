package xiaohongshu

import (
	"context"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// wheelTimeout bounds one wheel event. A person's flick lands at once; a tab
// that has not answered in 5 s will not answer.
const wheelTimeout = 5 * time.Second

// Wheel scrolls by dy pixels in steps, each event bounded by wheelTimeout and
// ctx. rod's Mouse.Scroll calls CDP with the tab's own context, never the
// caller's (page.Context(ctx).Mouse is the same Mouse, bound to the original
// page), so a tab that does not answer input hung it with no limit: the web
// browse stalls of 12-04..12-06 (five, each killed after 7 min).
func Wheel(ctx context.Context, page *rod.Page, dy float64, steps int) error {
	if steps < 1 {
		steps = 1
	}
	pos := page.Mouse.Position()
	for i := 0; i < steps; i++ {
		c, cancel := context.WithTimeout(ctx, wheelTimeout)
		err := proto.InputDispatchMouseEvent{
			Type: proto.InputDispatchMouseEventTypeMouseWheel, X: pos.X, Y: pos.Y, DeltaY: dy / float64(steps),
		}.Call(page.Context(c))
		cancel()
		if err != nil {
			return err
		}
	}
	return nil
}

// BringToFront makes page the browser's foreground tab, the way a person
// switches tabs before using one. Reads open their own tabs; an activity tab
// reused behind them got no answer to input (12-04..12-06).
func BringToFront(ctx context.Context, page *rod.Page) error {
	c, cancel := context.WithTimeout(ctx, wheelTimeout)
	defer cancel()
	return proto.TargetActivateTarget{TargetID: page.TargetID}.Call(page.Browser().Context(c))
}
