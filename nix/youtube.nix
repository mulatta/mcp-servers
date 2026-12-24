{
  lib,
  buildNpmPackage,
  importNpmLock,
  makeWrapper,
  nodejs,
}:

let
  root = ../mcp_servers/youtube;
in
buildNpmPackage {
  pname = "youtube-mcp";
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
      (root + "/examples")
    ];
  };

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
    makeWrapper ${lib.getExe nodejs} $out/bin/youtube-mcp \
      --add-flags "$out/lib/node_modules/youtube-mcp/dist/index.js"
  '';

  # Listing tools needs no browser session, so it proves the package loads offline.
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    printf '%s\n' \
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
      '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
      | $out/bin/youtube-mcp > tools.json
    grep -q youtube_get_watch_history tools.json
    runHook postInstallCheck
  '';

  meta = {
    description = "Read-only MCP server for a personal YouTube library";
    mainProgram = "youtube-mcp";
    inherit (nodejs.meta) platforms;
  };
}
