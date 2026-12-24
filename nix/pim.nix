{
  lib,
  buildNpmPackage,
  importNpmLock,
  makeWrapper,
  nodejs,
}:

let
  root = ../mcp_servers/pim;
in
buildNpmPackage {
  pname = "pim-mcp";
  version = "0.0.0";

  src = lib.fileset.toSource {
    inherit root;
    fileset = lib.fileset.unions [
      (root + "/package.json")
      (root + "/package-lock.json")
      (root + "/tsconfig.json")
      (root + "/tsconfig.build.json")
      (root + "/src")
      (root + "/tests")
    ];
  };

  # The VM test drives the server with its own MCP client; it is not
  # part of the server.
  outputs = [
    "out"
    "driver"
  ];

  nativeBuildInputs = [ makeWrapper ];

  npmDeps = importNpmLock { npmRoot = root; };
  inherit (importNpmLock) npmConfigHook;

  doCheck = true;
  checkPhase = ''
    runHook preCheck
    npm test
    runHook postCheck
  '';

  postInstall = ''
    makeWrapper ${lib.getExe nodejs} $out/bin/pim-mcp \
      --add-flags "$out/lib/node_modules/pim-mcp/dist/index.js"
    install -Dm644 tests/vm/driver.ts $driver/lib/vm-driver.ts
    makeWrapper ${lib.getExe nodejs} $driver/bin/pim-mcp-vm-driver \
      --add-flags "$driver/lib/vm-driver.ts"
  '';

  # Listing tools needs no sign-in, so it proves the package loads offline.
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    printf '%s\n' \
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
      '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
      | PIM_SERVER_URL=https://mail.example.test PIM_USERNAME=check \
        PIM_PASSWORD_FILE=<(printf synthetic) $out/bin/pim-mcp > tools.json
    grep -q pim_search_emails tools.json
    runHook postInstallCheck
  '';

  meta = {
    description = "MCP server for a Stalwart mail, calendar and contacts account over JMAP";
    mainProgram = "pim-mcp";
    inherit (nodejs.meta) platforms;
  };
}
