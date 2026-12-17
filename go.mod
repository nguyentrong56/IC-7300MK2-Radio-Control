module radiocontrol

go 1.27

require (
	connectrpc.com/connect v1.21.1
	github.com/creack/pty v1.1.24
	golang.org/x/term v0.49.0
	google.golang.org/protobuf v1.36.12
	gopkg.in/yaml.v3 v3.0.1
)

require golang.org/x/sys v0.51.0 // indirect

tool (
	connectrpc.com/connect/cmd/protoc-gen-connect-go
	google.golang.org/protobuf/cmd/protoc-gen-go
)
