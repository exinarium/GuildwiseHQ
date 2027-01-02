# Mac checklist

Checks of runner behaviour that the unit tests cover with fake process lists and probes, to be done by hand on a real Mac
before a release.

## Session leftovers and priority

- [ ] **Leftover sessions of a crashed runner are ended at start.** Start a runner, start a shift whose session starts a
      long-running child (for example `sleep 3600`), then `kill -9` the runner and start it again. The leftover session
      processes are gone (`ps -E -o pid,command | grep AOM_SHIFT_ENV_FILE`). A process of another user, and one of a
      second runner with another data folder, are still running.
- [ ] **A busy start does not switch session priority off.** Load every core (for example one `yes > /dev/null` per
      core), start the runner, then stop the load. If the start log says the priority test got no answer, a later session
      still runs at nice 10 (`ps -o pid,nice,command`).

## Uninstall

- [ ] **Uninstall of a runner finishes on a Mac.** Install a UAT runner (`--instance uat`), let it run for a while, then
      run `sudo /usr/local/lib/guildwise/uat/guildwise-admin uninstall --instance uat`. It finishes; at most one line
      says that only macOS's own background programs were still running. Afterwards
      `dscl . -read /Users/guildwise-runner-uat` fails and `/var/guildwise-runner-uat` is gone.
