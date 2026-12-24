{ lib, pkgs, ... }:
{
  settings = {
    tree-root-file = "flake.nix";
    excludes = [
      "*.lock"
      ".gitignore"
      "**/.direnv/**"
    ];
    formatter = {
      deadnix = {
        command = lib.getExe pkgs.deadnix;
        options = [ "--edit" ];
        includes = [ "*.nix" ];
        priority = 1;
      };
      nixfmt = {
        command = lib.getExe pkgs.nixfmt;
        includes = [ "*.nix" ];
        priority = 3;
      };
      mdformat = {
        command = lib.getExe pkgs.mdformat;
        includes = [ "*.md" ];
      };
      shellcheck = {
        command = lib.getExe pkgs.shellcheck;
        includes = [
          "*.sh"
          "*.bash"
          "*.envrc"
          "*.envrc.*"
        ];
        priority = 1;
      };
      shfmt = {
        command = lib.getExe pkgs.shfmt;
        options = [ "-w" ];
        includes = [
          "*.sh"
          "*.bash"
          "*.envrc"
          "*.envrc.*"
        ];
        priority = 2;
      };
      taplo = {
        command = lib.getExe pkgs.taplo;
        options = [ "format" ];
        includes = [ "*.toml" ];
      };
      yamlfmt = {
        command = lib.getExe pkgs.yamlfmt;
        includes = [
          "*.yaml"
          "*.yml"
        ];
      };
      ruff-check = {
        command = lib.getExe pkgs.ruff;
        options = [
          "check"
          "--fix"
        ];
        includes = [
          "*.py"
          "*.pyi"
        ];
        priority = 1;
      };
      ruff-format = {
        command = lib.getExe pkgs.ruff;
        options = [ "format" ];
        includes = [
          "*.py"
          "*.pyi"
        ];
        priority = 2;
      };
    };
  };
}
