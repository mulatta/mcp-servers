{
  description = "MCP servers for personal use.";

  nixConfig.allow-import-from-derivation = false;

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flakelet = {
      url = "github:Mic92/flakelet";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      flakelet,
      ...
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      inherit (nixpkgs) lib;

      eachSystem = lib.genAttrs systems;

      pkgsFor = eachSystem (system: import nixpkgs { inherit system; });

      formatter = eachSystem (system: pkgsFor.${system}.treefmt.withConfig ./nix/treefmt.nix);

      packages = eachSystem (
        system:
        let
          pkgs = pkgsFor.${system};
        in
        {
          youtube = pkgs.callPackage ./nix/youtube.nix { };
          pim = pkgs.callPackage ./nix/pim.nix { };
          instagram = pkgs.callPackage ./nix/instagram.nix { };
        }
      );

      devShells = eachSystem (
        system:
        import ./nix/shell.nix {
          pkgs = pkgsFor.${system};
        }
      );
    in

    {
      inherit devShells formatter packages;

      # Run on a host with flakelet (https://github.com/Mic92/flakelet): the
      # server updates from this flake independently of the host system.
      flakelets.youtube = import ./nix/flakelet-youtube.nix;
      flakelets.pim = import ./nix/flakelet-pim.nix;
      flakelets.instagram = import ./nix/flakelet-instagram.nix;

      checks = eachSystem (
        system:
        {
          formatting = formatter.${system}.check self;
        }
        // lib.mapAttrs' (name: package: lib.nameValuePair "package-${name}" package) packages.${system}
        // lib.mapAttrs' (name: shell: lib.nameValuePair "devshell-${name}" shell) devShells.${system}
        // lib.optionalAttrs pkgsFor.${system}.stdenv.hostPlatform.isLinux (
          let
            # Test-only credential; the VM serves no real account.
            flakeletTest = {
              tokenFile = "/etc/youtube-mcp-token";
              token = "flakelet-vm-test-token-0123456789abcdef";
              host = "youtube-mcp.example";
            };
            # Renders the units as a host would, so option or unit-key mistakes fail here.
            artifact = flakelet.lib.buildArtifact pkgsFor.${system} {
              name = "youtube-mcp";
              module = self.flakelets.youtube;
              settings = {
                inherit (flakeletTest) tokenFile;
                allowedHosts = [ flakeletTest.host ];
              };
            };
            # Test-only credential; the VM serves no real account.
            instagramTest = {
              tokenFile = "/etc/instagram-mcp-token";
              token = "flakelet-vm-test-token-instagram-0123456789abcdef";
              host = "instagram-mcp.example";
            };
            instagramArtifact = flakelet.lib.buildArtifact pkgsFor.${system} {
              name = "instagram-mcp";
              module = self.flakelets.instagram;
              settings = {
                inherit (instagramTest) tokenFile;
                allowedHosts = [ instagramTest.host ];
                writes = [ "collection" ];
              };
            };
            # Test-only credential; the VM's Stalwart holds no real account.
            pimTest = {
              tokenFile = "/etc/pim-mcp-token";
              token = "flakelet-vm-test-token-pim-0123456789abcdef";
              username = "tester";
              # Written by the test once Kanidm has issued the password.
              passwordFile = "/run/pim-mcp-password";
            };
            pimArtifact = flakelet.lib.buildArtifact pkgsFor.${system} {
              name = "pim-mcp";
              module = self.flakelets.pim;
              settings = {
                inherit (pimTest) tokenFile username passwordFile;
                serverUrl = "http://127.0.0.1:8080";
                timeZone = "Asia/Seoul";
                tools = [
                  "pim_list_mailboxes"
                  "pim_search_emails"
                  "pim_get_email"
                  "pim_get_attachment"
                  "pim_get_thread"
                  "pim_list_identities"
                  "pim_list_calendars"
                  "pim_search_events"
                  "pim_get_event"
                  "pim_list_tasks"
                  "pim_get_task"
                  "pim_list_address_books"
                  "pim_search_contacts"
                  "pim_get_contact"
                  "pim_get_vacation"
                  "pim_list_sieve_scripts"
                  "pim_get_sieve_script"
                  "pim_set_email_flags"
                  "pim_move_emails"
                  "pim_add_emails_to_mailbox"
                  "pim_remove_emails_from_mailbox"
                  "pim_create_mailbox"
                  "pim_update_mailbox"
                  "pim_delete_mailbox"
                  "pim_report_spam"
                  "pim_report_not_spam"
                  "pim_trash_emails"
                  "pim_destroy_emails"
                  "pim_create_draft"
                  "pim_update_draft"
                  "pim_delete_draft"
                  "pim_send_draft"
                  "pim_send_email"
                  "pim_validate_sieve_script"
                  "pim_save_sieve_script"
                  "pim_activate_sieve_script"
                  "pim_delete_sieve_script"
                  "pim_set_vacation"
                  "pim_create_calendar"
                  "pim_update_calendar"
                  "pim_create_event"
                  "pim_update_event"
                  "pim_delete_event"
                  "pim_create_task"
                  "pim_update_task"
                  "pim_complete_task"
                  "pim_delete_task"
                  "pim_create_address_book"
                  "pim_update_address_book"
                  "pim_create_contact"
                  "pim_update_contact"
                  "pim_move_contact"
                  "pim_delete_contact"
                  "pim_create_contact_group"
                  "pim_add_contacts_to_group"
                  "pim_remove_contacts_from_group"
                ];
              };
            };
          in
          {
            flakelet-pim = pimArtifact;
            vm-flakelet-pim = pkgsFor.${system}.testers.runNixOSTest (
              import ./nix/flakelet-pim-test.nix (
                pimTest
                // {
                  artifact = pimArtifact;
                  inherit (packages.${system}.pim) driver;
                  flakeletModule = flakelet.nixosModules.flakelet;
                }
              )
            );
            flakelet-instagram = instagramArtifact;
            vm-flakelet-instagram = pkgsFor.${system}.testers.runNixOSTest (
              import ./nix/flakelet-instagram-test.nix (
                instagramTest
                // {
                  artifact = instagramArtifact;
                  flakeletModule = flakelet.nixosModules.flakelet;
                }
              )
            );
            flakelet-youtube = artifact;
            vm-flakelet-youtube = pkgsFor.${system}.testers.runNixOSTest (
              import ./nix/flakelet-youtube-test.nix (
                flakeletTest
                // {
                  inherit artifact;
                  flakeletModule = flakelet.nixosModules.flakelet;
                }
              )
            );
          }
        )
      );
    };
}
