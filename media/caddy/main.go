// Caddy v2.11.9 with the standard modules, built from this module so the dependency versions are locked in go.sum
// (media/Dockerfile, stage "caddy"). Same modules as the upstream caddy image; only flagged dependencies are newer.
package main

import (
	caddycmd "github.com/caddyserver/caddy/v2/cmd"

	_ "github.com/caddyserver/caddy/v2/modules/standard"
)

func main() {
	caddycmd.Main()
}
