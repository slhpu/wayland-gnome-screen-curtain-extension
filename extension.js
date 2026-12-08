/* Screen Curtain is an accessibility extension for Wayland in GNOME 50/51.
 It creates a pure black overlay actor group and reduces display brightness 
 to 0 via brightnessctl to protect visual privacy while offering screen reader feedback. 
*/

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

/* Values used for persisting/restoring brightness safely.
   If we cannot learn a usable pre-curtain brightness, restore to this level
   instead of leaving the panel at 0 forever.
*/
const FALLBACK_RESTORE_BRIGHTNESS = '50%';
const STATE_DIR_NAME = 'screen-curtain';
const STATE_FILE_NAME = 'saved-brightness.json';
// Device names and values are passed to brightnessctl as argv, so validate them
// (also protects against a tampered state file).
const SAFE_DEVICE_RE = /^[A-Za-z0-9_.:@+][A-Za-z0-9_.:@+-]*$/;
const SAFE_VALUE_RE = /^\d+%?$/;
/* A saved "original" brightness below this fraction of the device maximum is
   treated as unusable (e.g. 655 of 65535, about 1%). Such a value is what a
   resume can leave behind after the curtain dimmed the panel, and restoring to
   it would look like a black screen. The fallback is used instead.
*/
const MIN_USABLE_BRIGHTNESS_FRACTION = 0.02;

// MouseSpriteContent adapted from Soft Brightness Plus copied largely from cursor.js
const MouseSpriteContent = GObject.registerClass({
    Implements: [Clutter.Content],
}, class MouseSpriteContent extends GObject.Object {
    _init() {
        super._init();
        this._texture = null;
    }

    vfunc_get_preferred_size() {
        if (!this._texture)
            return [false, 0, 0];

        return [true, this._texture.get_width(), this._texture.get_height()];
    }

    vfunc_paint_content(actor, node, _paintContext) {
        if (!this._texture)
            return;

        let [minFilter, magFilter] = actor.get_content_scaling_filters();
        let textureNode = new Clutter.TextureNode(this._texture,
            null, minFilter, magFilter);
        textureNode.set_name('ScreenCurtainMouseSpriteContent');
        node.add_child(textureNode);

        textureNode.add_rectangle(actor.get_content_box());
    }

    get texture() {
        return this._texture;
    }

    set texture(coglTexture) {
        if (this._texture === coglTexture)
            return;

        let oldTexture = this._texture;
        this._texture = coglTexture;
        this.invalidate();

        if (!oldTexture || !coglTexture ||
            oldTexture.get_width() !== coglTexture.get_width() ||
            oldTexture.get_height() !== coglTexture.get_height())
            this.invalidate_size();
    }
});

// CursorTrackerPointerWatcher adapted from Soft Brightness Plus cursor.js
class CursorTrackerPointerWatcher {
    constructor(cursorTracker) {
        this._cursorTracker = cursorTracker;
    }

    addWatch(fn) {
        const laters = global.compositor.get_laters();
        let laterId = 0;
        const positionId = this._cursorTracker.connect('position-invalidated', () => {
            if (laterId)
                return;
            laterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
                laterId = 0;
                fn();
                return GLib.SOURCE_REMOVE;
            });
        });
        return {
            remove: () => {
                this._cursorTracker.disconnect(positionId);
                if (laterId)
                    laters.remove(laterId);
            },
        };
    }
}

// Keyboard shortcuts work in a normal session but not on the lock, unlock or
// login screens. The curtain clears itself there and comes back after unlock,
// so changing it on the lock screen would only let someone at a locked screen
// flip a saved setting. Listed explicitly rather than ALL minus some modes,
// because bitwise maths on ALL can produce a negative number.
const SHORTCUT_ACTION_MODES =
    Shell.ActionMode.NORMAL |
    Shell.ActionMode.OVERVIEW |
    Shell.ActionMode.SYSTEM_MODAL |
    Shell.ActionMode.LOOKING_GLASS |
    Shell.ActionMode.POPUP;

export default class ScreenCurtainExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._actorGroup = null;
        this._overlays = [];
        this._curtainActive = false;
        this._cursorHidden = false;
        this._cursorUnfocusInhibited = false;
        this._userForcedMouseVisible = false;
        // Track whether unredirect has been disabled so reference counts never leak
        this._unredirectInhibited = false;
        // Guard against re-entrant stage restacking and external GSettings sync loops
        this._isRestacking = false;
        this._restackLaterId = 0;
        this._syncingSetting = false;
        this._idleInitId = 0;
        this._idleWakeId = 0;
        // One-shot safety-net re-sync after unlock/resume
        this._resyncTimeoutId = 0;
        // Final brightness restore after resume when the curtain must not be showing
        this._resumeRestoreTimeoutId = 0;
        this._lockedChangedId = 0;
        this._windowCreatedIdleIds = new Set();
        this._brightnessGeneration = 0;
        this._cancellable = new Gio.Cancellable();
        this._cursorTracker = global.backend.get_cursor_tracker
            ? global.backend.get_cursor_tracker()
            : Meta.CursorTracker.get_for_display(global.display);
        this._dbusConnection = Gio.DBus.system;
        // Map of backlight device name -> saved brightness string before curtain activation
        this._savedBrightnessMap = new Map();
        this._missingBrightnessCtlLogged = false;
        this._missingSeatLogged = false;
        // Check once, now, that brightness control can work at all: brightnessctl
        // must be installed AND the system must have a backlight class device
        // (a desktop with only external monitors has none). If either is missing,
        // none of the brightness code runs for this session.
        this._checkBrightnessAvailable();
        // Reload values saved by a previous session that ended while dimmed
        if (this._brightnessAvailable) this._loadSavedBrightness();

        // Mouse cloning properties
        this._cursorSprite = null;
        this._cursorActor = null;
        this._cursorWatcher = null;
        this._cursorWatch = null;
        this._cursorChangedConnection = null;
        this._cursorVisibilityChangedConnection = null;

        // Listen for changes to the pointer-inhibition setting dynamically
        this._inhibitionChangedId = this._settings.connect('changed::pointer-inhibition', () => {
            if (this._curtainActive) {
                this._updateMouseInhibitionState();
            }
        });

        // Apply the brightness control switch immediately when it is toggled in preferences
        this._brightnessControlChangedId = this._settings.connect('changed::brightness-control', () => {
            if (!this._settings) return;
            // The extension only writes this switch during enable(), before this
            // handler is connected, so any change seen here is the user's. Their
            // choice replaces the automatic one.
            if (this._settings.get_boolean('brightness-auto-disabled'))
                this._settings.set_boolean('brightness-auto-disabled', false);
            if (!this._isBrightnessControlEnabled()) {
                // Switched off: put the backlight back and forget the saved levels
                this._restoreBrightness();
            } else if (this._curtainActive && !this._isShieldUp()) {
                // Switched on while the curtain is showing: dim the backlight now
                this._setBrightnessToZero();
            }
        });

        // Keep internal curtain state synchronized if curtain-active changes externally
        this._curtainActiveChangedId = this._settings.connect('changed::curtain-active', () => {
            if (this._syncingSetting || !this._settings) return;
            const desiredState = this._settings.get_boolean('curtain-active');
            if (desiredState !== this._curtainActive) {
                this._setCurtainState(desiredState);
            }
        });

        // Create master actor container for stage overlays (non-reactive so pointer clicks pass through)
        this._actorGroup = new St.Widget({
            name: 'screen-curtain-overlay-group',
            reactive: false
        });
        this._resetGroupSize();
        global.stage.add_child(this._actorGroup);

        // Connect directly to child-added/child-removed
        this._actorAddedConnection = global.stage.connect(
            'child-added',
            this._scheduleRestack.bind(this)
        );
        this._actorRemovedConnection = global.stage.connect(
            'child-removed',
            this._scheduleRestack.bind(this)
        );

        // Keep overlays properly stacked during full-screen window transitions
        this._inFullscreenChangedId = global.stage.connect('notify::in-fullscreen', () => {
            if (this._curtainActive) {
                this._applyUnredirectInhibition(true);
                this._scheduleRestack();
            }
        });

        // Enforce z-index stack handling when new windows spawn
        this._windowCreatedId = global.display.connect('window-created', (_, _window) => {
            if (this._curtainActive) {
                const idleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    this._windowCreatedIdleIds.delete(idleId);
                    if (this._curtainActive) {
                        this._applyUnredirectInhibition(true);
                        this._scheduleRestack();
                    }
                    return GLib.SOURCE_REMOVE;
                });
                this._windowCreatedIdleIds.add(idleId);
            }
        });

        // Register master toggle shortcut keybinding
        Main.wm.addKeybinding(
            'curtain-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            SHORTCUT_ACTION_MODES,
            // Toggle the *wanted* state (the setting), not "overlays drawn".
            // The action mode keeps this off the lock screen; the shield check
            // is a second guard for the moments around locking and unlocking.
            () => {
                if (this._isShieldUp()) return;
                this._setCurtainState(!this._isCurtainWanted());
            }
        );

        // Register status announcement shortcut keybinding
        Main.wm.addKeybinding(
            'status-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            SHORTCUT_ACTION_MODES,
            () => {
                if (this._isShieldUp()) return;
                // Repair any drift between "wanted" and "drawn" before reporting
                this._syncCurtain();
                // Report the wanted state
                if (this._isCurtainWanted()) {
                    this._speakFeedback(_('Screen curtain is on'));
                } else {
                    this._speakFeedback(_('Screen curtain is off'));
                }
            }
        );

        // Register mouse visibility shortcut keybinding (bypassed if pointer-inhibition is disabled)
        Main.wm.addKeybinding(
            'mouse-shortcut',
            this._settings,
            Meta.KeyBindingFlags.NONE,
            SHORTCUT_ACTION_MODES,
            () => {
                if (this._isShieldUp()) return;
                if (!this._settings.get_boolean('pointer-inhibition')) {
                    this._speakFeedback(_('Pointer inhibition is disabled'));
                    return;
                }

                if (this._curtainActive) {
                    // Toggle forced visibility state when curtain is active
                    this._userForcedMouseVisible = !this._userForcedMouseVisible;
                    this._updateMouseInhibitionState();
                    if (this._userForcedMouseVisible) {
                        this._speakFeedback(_('Mouse cursor visible'));
                    } else {
                        this._speakFeedback(_('Mouse cursor hidden'));
                    }
                } else {
                    // When curtain is off, shortcut output must be "screen curtain is off"
                    this._speakFeedback(_('Screen curtain is off'));
                }
            }
        );

        // Recompute curtain dimensions when display monitor configurations change
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => {
            this._resetGroupSize();
            this._syncCurtain(true);
        });

        this._lockScreenSignalId = Main.screenShield?.connect(
            'active-changed', () => this._onShieldActiveChanged()) ?? 0;
        this._lockedChangedId = Main.screenShield?.connect(
            'locked-changed', () => this._onShieldActiveChanged()) ?? 0;

        // Handle Suspend/Resume power states via system D-Bus signals
        this._setupSleepListener();

        /*recover from an unclean exit (crash/logout while dimmed).
         If values were saved but the curtain should not be on right now, put the
         brightness back immediately. If the curtain IS wanted, keep the saved
         originals: _setBrightnessToZero() will not overwrite them with 0.
        */
        if (this._savedBrightnessMap.size > 0 &&
            (!this._settings.get_boolean('curtain-active') || this._isShieldUp())) {
            this._restoreBrightness();
        }

        // Restore active curtain state automatically if enabled upon session start
        if (this._settings.get_boolean('curtain-active')) {
            this._idleInitId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._idleInitId = 0;
                if (this._settings && this._settings.get_boolean('curtain-active') && !this._isShieldUp()) {
                    this._setCurtainState(true);
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    disable() {
        // Cancel any in-flight asynchronous subprocess operations immediately
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        if (this._restackLaterId) {
            global.compositor.get_laters().remove(this._restackLaterId);
            this._restackLaterId = 0;
        }

        if (this._inhibitionChangedId && this._settings) {
            this._settings.disconnect(this._inhibitionChangedId);
            this._inhibitionChangedId = 0;
        }

        if (this._curtainActiveChangedId && this._settings) {
            this._settings.disconnect(this._curtainActiveChangedId);
            this._curtainActiveChangedId = 0;
        }

        if (this._brightnessControlChangedId && this._settings) {
            this._settings.disconnect(this._brightnessControlChangedId);
            this._brightnessControlChangedId = 0;
        }

        // Clean up all background listeners, event connections, and timers
        if (this._idleInitId) {
            GLib.source_remove(this._idleInitId);
            this._idleInitId = 0;
        }
        if (this._idleWakeId) {
            GLib.source_remove(this._idleWakeId);
            this._idleWakeId = 0;
        }
        for (const idleId of this._windowCreatedIdleIds) {
            GLib.source_remove(idleId);
        }
        this._windowCreatedIdleIds.clear();

        if (this._actorAddedConnection) {
            global.stage.disconnect(this._actorAddedConnection);
            this._actorAddedConnection = null;
        }

        if (this._actorRemovedConnection) {
            global.stage.disconnect(this._actorRemovedConnection);
            this._actorRemovedConnection = null;
        }

        if (this._inFullscreenChangedId) {
            global.stage.disconnect(this._inFullscreenChangedId);
            this._inFullscreenChangedId = 0;
        }

        if (this._windowCreatedId) {
            global.display.disconnect(this._windowCreatedId);
            this._windowCreatedId = 0;
        }

        if (this._dbusConnection && this._sleepSignalId) {
            this._dbusConnection.signal_unsubscribe(this._sleepSignalId);
            this._sleepSignalId = 0;
        }

        if (this._resyncTimeoutId) {
            GLib.source_remove(this._resyncTimeoutId);
            this._resyncTimeoutId = 0;
        }

        if (this._resumeRestoreTimeoutId) {
            GLib.source_remove(this._resumeRestoreTimeoutId);
            this._resumeRestoreTimeoutId = 0;
        }

        if (this._lockedChangedId && Main.screenShield) {
            Main.screenShield.disconnect(this._lockedChangedId);
            this._lockedChangedId = 0;
        }

        if (this._lockScreenSignalId && Main.screenShield) {
            Main.screenShield.disconnect(this._lockScreenSignalId);
            this._lockScreenSignalId = 0;
        }

        if (this._monitorsChangedId) {
            Main.layoutManager.disconnect(this._monitorsChangedId);
            this._monitorsChangedId = 0;
        }

        // Restore hardware state and destroy overlay components
        this._userForcedMouseVisible = false;
        this._restoreBrightness();
        this._clearCurtainLayers();

        if (this._actorGroup) {
            global.stage.remove_child(this._actorGroup);
            this._actorGroup.destroy();
            this._actorGroup = null;
        }

        Main.wm.removeKeybinding('curtain-shortcut');
        Main.wm.removeKeybinding('status-shortcut');
        Main.wm.removeKeybinding('mouse-shortcut');
        this._settings = null;
        this._cursorTracker = null;
        this._dbusConnection = null;
        this._savedBrightnessMap.clear();
        this._brightnessAvailable = false;
        this._missingBrightnessCtlLogged = false;
        this._isRestacking = false;
    }

    // True while the lock screen / screen shield is showing.
    // `active` turns true as soon as the shield appears, before `locked` does.
    _isShieldUp() {
        const shield = Main.screenShield;
        return !!shield && !!(shield.active || shield.locked);
    }

    // What the user WANTS (persisted setting), as opposed to
    // `_curtainActive`, which only says whether overlays are drawn right now.
    _isCurtainWanted() {
        return this._settings ? this._settings.get_boolean('curtain-active') : this._curtainActive;
    }

    // React to the lock screen appearing or going away
    _onShieldActiveChanged() {
        if (!this._settings) return;

        if (this._idleWakeId) {
            GLib.source_remove(this._idleWakeId);
            this._idleWakeId = 0;
        }
        if (this._resyncTimeoutId) {
            GLib.source_remove(this._resyncTimeoutId);
            this._resyncTimeoutId = 0;
        }

        // Always remove the overlay first so the lock/auth screen is visible
        this._clearCurtainLayers();

        if (this._isShieldUp()) {
            // Lock screen is up: give the panel its brightness back
            this._restoreBrightness();
            return;
        }

        // Unlocked: re-apply the curtain if the user still wants it
        this._scheduleSync();
    }

    /* Reconcile what is DRAWN with what SHOULD be drawn (wanted setting and
     no lock screen). Safe to call any time: it only acts when the two disagree.
     Draws if the curtain is wanted but missing or has the wrong number of overlays
     (e.g. a draw bailed out because no monitors existed yet), clears it if it should
     not be showing. forceRedraw rebuilds overlays for a changed monitor layout.
    */ 
    _syncCurtain(forceRedraw = false) {
        if (!this._settings || !this._actorGroup) return;

        const shouldShow = this._isCurtainWanted() && !this._isShieldUp();

        if (shouldShow) {
            const needsDraw = forceRedraw || !this._curtainActive ||
                this._overlays.length !== Main.layoutManager.monitors.length;
            if (needsDraw) {
                this._drawCurtainLayers();
                // Idempotent: originals already saved are never overwritten with 0
                if (this._curtainActive)
                    this._setBrightnessToZero();
            }
        } else if (this._curtainActive || this._overlays.length > 0) {
            this._clearCurtainLayers();
        }

        // Saved originals are kept across suspend. If the curtain is no longer
        // wanted, nothing should stay dimmed, so put the brightness back now.
        if (!this._isCurtainWanted() && this._savedBrightnessMap.size > 0)
            this._restoreBrightness();
    }

    // Sync on the next idle, then once more shortly after. Waking displays
    // can report zero monitors or reconfigure late, so a single attempt can miss.
    _scheduleSync() {
        if (this._idleWakeId) {
            GLib.source_remove(this._idleWakeId);
            this._idleWakeId = 0;
        }
        if (this._resyncTimeoutId) {
            GLib.source_remove(this._resyncTimeoutId);
            this._resyncTimeoutId = 0;
        }

        this._idleWakeId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._idleWakeId = 0;
            this._syncCurtain();
            return GLib.SOURCE_REMOVE;
        });

        this._resyncTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._resyncTimeoutId = 0;
            this._syncCurtain();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Read a backlight device's maximum raw brightness, or null if unknown
    _readMaxBrightness(device) {
        if (!device || device === '__default__' || !SAFE_DEVICE_RE.test(device)) return null;
        try {
            const path = GLib.build_filenamev(['/sys/class/backlight', device, 'max_brightness']);
            const [ok, contents] = GLib.file_get_contents(path);
            if (!ok || !contents) return null;
            const max = parseInt(new TextDecoder().decode(contents).trim(), 10);
            return Number.isFinite(max) && max > 0 ? max : null;
        } catch (_e) {
            return null;
        }
    }

    // True if `value` is a safe, nonzero brightness that is not suspiciously close to 0
    _isUsableBrightness(value, device) {
        if (typeof value !== 'string' || !SAFE_VALUE_RE.test(value)) return false;
        // Reject any zero form ('0', '00', '0%')
        if (/^0+%?$/.test(value)) return false;

        const number = parseInt(value, 10);
        if (value.endsWith('%'))
            return number / 100 >= MIN_USABLE_BRIGHTNESS_FRACTION;

        const max = this._readMaxBrightness(device);
        // Without a known maximum we can only insist on nonzero
        return max === null || number / max >= MIN_USABLE_BRIGHTNESS_FRACTION;
    }

    // Location of the file that survives crashes/logouts
    _getStateFilePath() {
        return GLib.build_filenamev([GLib.get_user_state_dir(), STATE_DIR_NAME, STATE_FILE_NAME]);
    }

    // Write the saved-brightness map to disk (or delete the file when empty)
    _persistSavedBrightness() {
        const path = this._getStateFilePath();
        try {
            if (this._savedBrightnessMap.size === 0) {
                if (GLib.file_test(path, GLib.FileTest.EXISTS))
                    GLib.unlink(path);
                return;
            }
            GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700);
            const json = JSON.stringify(Object.fromEntries(this._savedBrightnessMap));
            GLib.file_set_contents(path, new TextEncoder().encode(json));
        } catch (e) {
            console.error(`ScreenCurtain: Failed to persist saved brightness: ${e.message}`);
        }
    }

    // Load values left behind by a previous session, validating each one
    _loadSavedBrightness() {
        const path = this._getStateFilePath();
        try {
            if (!GLib.file_test(path, GLib.FileTest.EXISTS)) return;
            const [ok, contents] = GLib.file_get_contents(path);
            if (!ok) return;
            const parsed = JSON.parse(new TextDecoder().decode(contents));
            if (!parsed || typeof parsed !== 'object') return;
            for (const [name, value] of Object.entries(parsed)) {
                if (!SAFE_DEVICE_RE.test(name)) continue;
                if (typeof value !== 'string' || !SAFE_VALUE_RE.test(value)) continue;
                // A zero value in the file would restore to a black screen; ignore it
                if (/^0+%?$/.test(value)) continue;
                // A near-zero value (e.g. saved by an older version after a bad
                // resume) is just as dark, so restore to the fallback instead
                this._savedBrightnessMap.set(
                    name,
                    this._isUsableBrightness(value, name) ? value : FALLBACK_RESTORE_BRIGHTNESS
                );
            }
        } catch (e) {
            console.error(`ScreenCurtain: Failed to load saved brightness: ${e.message}`);
        }
    }

    // Remember the pre-curtain brightness for a device exactly once.
    _rememberBrightness(name, current) {
        if (this._savedBrightnessMap.has(name)) return;
        // Reject zero and near-zero values so we never persist a dark restore target
        const usable = this._isUsableBrightness(current, name);
        this._savedBrightnessMap.set(name, usable ? current : FALLBACK_RESTORE_BRIGHTNESS);
        this._persistSavedBrightness();
    }

    // Reset the size of the overlay across monitor layouts
    _resetGroupSize() {
        if (this._actorGroup && Main.layoutManager) {
            let maxWidth = 0;
            let maxHeight = 0;
            for (let monitor of Main.layoutManager.monitors) {
                maxWidth = Math.max(maxWidth, monitor.x + monitor.width);
                maxHeight = Math.max(maxHeight, monitor.y + monitor.height);
            }
            this._actorGroup.set_size(
                maxWidth > 0 ? maxWidth : global.stage.width,
                maxHeight > 0 ? maxHeight : global.stage.height
            );
        }
    }

    // Schedule restacking before redraw so stage child mutations never recurse synchronously
    _scheduleRestack() {
        if (this._restackLaterId || !this._actorGroup) return;
        const laters = global.compositor.get_laters();
        this._restackLaterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._restackLaterId = 0;
            this._restackOverlays();
            return GLib.SOURCE_REMOVE;
        });
    }


    // Keep the overlay above everything in the global stage
    _restackOverlays() {
        if (this._isRestacking || !this._actorGroup || !this._actorGroup.get_parent()) return;

        this._isRestacking = true;
        try {
            const parent = this._actorGroup.get_parent();
            if (parent) {
                parent.set_child_above_sibling(this._actorGroup, null);
            }

            for (let i = 0; i < this._overlays.length; i++) {
                if (this._overlays[i]) {
                    this._actorGroup.set_child_above_sibling(this._overlays[i], null);
                }
            }

            if (this._cursorActor) {
                this._actorGroup.set_child_above_sibling(this._cursorActor, null);
            }
        } finally {
            this._isRestacking = false;
        }
    }

    // Toggle Wayland unredirect capability idempotently to avoid unbalanced reference counts
    _applyUnredirectInhibition(inhibit) {
        if (this._unredirectInhibited === inhibit) return;

        try {
            if (inhibit) {
                if (global.compositor?.disable_unredirect !== undefined) {
                    global.compositor.disable_unredirect();
                } else if (typeof Meta.disable_unredirect_for_display === 'function') {
                    Meta.disable_unredirect_for_display(global.display);
                }
            } else {
                if (global.compositor?.enable_unredirect !== undefined) {
                    global.compositor.enable_unredirect();
                } else if (typeof Meta.enable_unredirect_for_display === 'function') {
                    Meta.enable_unredirect_for_display(global.display);
                }
            }
            this._unredirectInhibited = inhibit;
        } catch (e) {
            console.error(`ScreenCurtain: Failed to toggle unredirect: ${e.message}`);
        }
    }

    // Resolve brightnessctl binary path, checking PATH and common system locations
    _getBrightnessCtlBin() {
        let bin = GLib.find_program_in_path('brightnessctl');
        if (bin) {
            this._missingBrightnessCtlLogged = false;
            return bin;
        }
        const fallbackPaths = ['/usr/bin/brightnessctl', '/bin/brightnessctl', '/usr/local/bin/brightnessctl'];
        for (const candidate of fallbackPaths) {
            if (GLib.file_test(candidate, GLib.FileTest.IS_EXECUTABLE)) {
                this._missingBrightnessCtlLogged = false;
                return candidate;
            }
        }
        if (!this._missingBrightnessCtlLogged) {
            console.error('ScreenCurtain: brightnessctl not found; hardware backlight dimming is off until the extension is re-enabled');
            this._missingBrightnessCtlLogged = true;
        }
        return null;
    }

    // Verify brightnessctl availability on demand in case PATH changed after enable()
    _ensureBrightnessCtl() {
        return this._brightnessAvailable === true;
    }

    // Sets the flag every brightness path is gated on: true only if brightnessctl
    // is installed and a backlight class device exists. Runs once, from enable().
    _checkBrightnessAvailable() {
        const hasBin = this._getBrightnessCtlBin() !== null;
        const hasDevice = hasBin && this._readSysfsBacklightDevices().length > 0;

        if (hasBin && !hasDevice)
            console.log('ScreenCurtain: no backlight device found; hardware backlight dimming is off for this session');

        this._brightnessAvailable = hasBin && hasDevice;

        if (!this._settings) return;

        if (!this._brightnessAvailable) {
            // Brightness control cannot work here, so show that in preferences
            // too, and remember that the extension (not the user) turned it off.
            if (this._settings.get_boolean('brightness-control')) {
                this._settings.set_boolean('brightness-control', false);
                this._settings.set_boolean('brightness-auto-disabled', true);
                console.log('ScreenCurtain: turned the brightness control preference off because brightness control is not available');
            }
        } else if (this._settings.get_boolean('brightness-auto-disabled')) {
            // It works now, and only the extension had turned it off, so turn it
            // back on. A switch the user turned off themselves is never touched.
            this._settings.set_boolean('brightness-control', true);
            this._settings.set_boolean('brightness-auto-disabled', false);
            console.log('ScreenCurtain: brightness control is available again; turned the preference back on');
        }
    }

    // Read backlight devices directly from /sys/class/backlight to avoid synchronous compositor blocking
    _readSysfsBacklightDevices() {
        const devices = [];
        const basePath = '/sys/class/backlight';
        if (!GLib.file_test(basePath, GLib.FileTest.EXISTS)) {
            return devices;
        }

        // GLib.Dir.open() throws (GLib.FileError) if the directory is unreadable,
        // so it must be guarded; callers then fall back to the brightnessctl listing.
        let dir;
        try {
            dir = GLib.Dir.open(basePath, 0);
        } catch (e) {
            console.warn(`ScreenCurtain: Cannot open '${basePath}': ${e.message}`);
            return devices;
        }
        if (!dir) return devices;

        try {
            let entry;
            while ((entry = dir.read_name()) !== null) {
                const brightnessPath = GLib.build_filenamev([basePath, entry, 'brightness']);
                if (!GLib.file_test(brightnessPath, GLib.FileTest.EXISTS)) continue;

                try {
                    const [ok, contents] = GLib.file_get_contents(brightnessPath);
                    if (ok && contents) {
                        const current = new TextDecoder().decode(contents).trim();
                        if (current.length > 0) {
                            devices.push({ name: entry, current });
                        }
                    }
                } catch (e) {
                    // Skip this entry, but say why so a broken device is visible in the journal
                    console.warn(`ScreenCurtain: Skipping unreadable backlight entry '${entry}': ${e.message}`);
                }
            }
        } finally {
            dir.close();
        }
        return devices;
    }

    // Discover all backlight class devices via brightnessctl asynchronously
    _getBacklightDevicesAsync(callback) {
        const sysfsDevices = this._readSysfsBacklightDevices();
        if (sysfsDevices.length > 0) {
            callback(sysfsDevices);
            return;
        }

        const bin = this._getBrightnessCtlBin();
        if (!bin) {
            callback([]);
            return;
        }

        try {
            const proc = Gio.Subprocess.new(
                [bin, '-m', '-l', '-c', 'backlight'],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                try {
                    const [, stdout, stderr] = p.communicate_utf8_finish(res);
                    if (!p.get_successful()) {
                        console.error(
                            `ScreenCurtain: brightnessctl list failed (exit ${p.get_exit_status()}): ${stderr ? stderr.trim() : 'no stderr'}`
                        );
                        callback([]);
                        return;
                    }

                    const devices = [];
                    if (stdout) {
                        for (const rawLine of stdout.split('\n')) {
                            const line = rawLine.trim();
                            if (!line) continue;
                            // Machine-readable (-m) format: device_name,class,current_brightness,percentage,max_brightness
                            const parts = line.split(',');
                            if (parts.length >= 3 && parts[1] === 'backlight' && parts[0]) {
                                devices.push({
                                    name: parts[0],
                                    current: parts[2].trim(),
                                });
                            }
                        }
                    }
                    callback(devices);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error(`ScreenCurtain: Failed to enumerate backlight devices: ${e.message}`);
                    }
                    callback([]);
                }
            });
        } catch (e) {
            console.error(`ScreenCurtain: Failed to start brightnessctl list: ${e.message}`);
            callback([]);
        }
    }

    // Query current backlight intensity level asynchronously using brightnessctl
    _getCurrentBrightnessAsync(device, callback) {
        if (device && device !== '__default__') {
            const sysfsPath = GLib.build_filenamev(['/sys/class/backlight', device, 'brightness']);
            if (GLib.file_test(sysfsPath, GLib.FileTest.EXISTS)) {
                try {
                    const [ok, contents] = GLib.file_get_contents(sysfsPath);
                    if (ok && contents) {
                        const val = new TextDecoder().decode(contents).trim();
                        callback(val.length > 0 ? val : null);
                        return;
                    }
                } catch (e) {
                    // Recoverable: log it, then fall through to the brightnessctl subprocess below
                    console.warn(`ScreenCurtain: sysfs brightness read failed for '${device}', falling back to brightnessctl: ${e.message}`);
                }
            }
        }

        const bin = this._getBrightnessCtlBin();
        if (!bin) {
            callback(null);
            return;
        }

        try {
            const argv = device
                ? [bin, '-d', device, 'get']
                : [bin, '-c', 'backlight', 'get']; // class-limited so the fallback never touches LEDs
            const proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                try {
                    const [, stdout, stderr] = p.communicate_utf8_finish(res);
                    if (!p.get_successful()) {
                        console.error(
                            `ScreenCurtain: brightnessctl get${device ? ` (${device})` : ''} failed (exit ${p.get_exit_status()}): ${stderr ? stderr.trim() : 'no stderr'}`
                        );
                        callback(null);
                        return;
                    }
                    const val = stdout ? stdout.trim() : '';
                    callback(val.length > 0 ? val : null);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error(`ScreenCurtain: Failed to get current brightness via brightnessctl: ${e.message}`);
                    }
                    callback(null);
                }
            });
        } catch (e) {
            console.error(`ScreenCurtain: Failed to start brightnessctl get: ${e.message}`);
            callback(null);
        }
    }

    // Execute brightnessctl configuration changes asynchronously with error logging
    _runBrightnessctl(value, device = null, generation = this._brightnessGeneration) {
        // Never pass unvalidated strings to the subprocess argv
        if (!SAFE_VALUE_RE.test(String(value)) || (device && !SAFE_DEVICE_RE.test(device))) {
            console.error(`ScreenCurtain: Refusing unsafe brightnessctl arguments (${device}, ${value})`);
            return;
        }
        const bin = this._getBrightnessCtlBin();
        if (!bin) return;

        try {
            const argv = device
                ? [bin, '-d', device, 'set', value.toString()]
                : [bin, '-c', 'backlight', 'set', value.toString()]; // class-limited, as above
            const proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                try {
                    const [, , stderr] = p.communicate_utf8_finish(res);
                    if (generation !== this._brightnessGeneration) {
                        return;
                    }
                    const exitStatus = p.get_exit_status();
                    if (!p.get_successful()) {
                        console.error(
                            `ScreenCurtain: brightnessctl set ${value}${device ? ` (${device})` : ''} failed (exit ${exitStatus}): ${stderr ? stderr.trim() : 'no stderr'}`
                        );
                    }
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error(`ScreenCurtain: brightnessctl set wait failed: ${e.message}`);
                    }
                }
            });
        } catch (e) {
            console.error(`ScreenCurtain: Failed to run brightnessctl set: ${e.message}`);
        }
    }

    // Save previous hardware brightness levels across all backlight devices and drop backlight brightness to 0
    // True unless the user switched brightness control off in preferences
    _isBrightnessControlEnabled() {
        return this._settings ? this._settings.get_boolean('brightness-control') : true;
    }

    _setBrightnessToZero() {
        // Restoring saved levels is never blocked by the switch, so turning it off
        // while the screen is dimmed can still bring the brightness back
        if (!this._isBrightnessControlEnabled()) return;
        if (!this._ensureBrightnessCtl()) return;

        const generation = ++this._brightnessGeneration;

        this._getBacklightDevicesAsync((devices) => {
            if (generation !== this._brightnessGeneration) return;

            if (devices.length > 0) {
                for (const dev of devices) {
                    if (this._savedBrightnessMap.has(dev.name)) {
                        // Already saved (e.g. recovered from disk): never overwrite with 0
                        this._runBrightnessctl(0, dev.name, generation);
                    } else if (dev.current && dev.current !== '0') {
                        this._rememberBrightness(dev.name, dev.current);
                        this._runBrightnessctl(0, dev.name, generation);
                    } else {
                        // Re-read the value; if it is still 0 or unreadable,
                        // _rememberBrightness stores the fallback instead of nothing
                        this._getCurrentBrightnessAsync(dev.name, (current) => {
                            if (generation !== this._brightnessGeneration) return;
                            this._rememberBrightness(dev.name, current);
                            this._runBrightnessctl(0, dev.name, generation);
                        });
                    }
                }
            } else {
                // Fallback to default device if backlight class enumeration returned none
                if (this._savedBrightnessMap.has('__default__')) {
                    this._runBrightnessctl(0, null, generation);
                } else {
                    this._getCurrentBrightnessAsync(null, (current) => {
                        if (generation !== this._brightnessGeneration) return;
                        this._rememberBrightness('__default__', current);
                        this._runBrightnessctl(0, null, generation);
                    });
                }
            }
        });
    }

    // Best-effort guess whether a backlight device is the laptop's own panel.
    // External monitors exposed by the ddcci driver sit on an I2C bus; internal
    // panels register through the GPU, ACPI or a platform driver.
    _isInternalBacklight(device) {
        if (!device || device === '__default__' || !SAFE_DEVICE_RE.test(device)) return false;
        if (device.startsWith('ddcci')) return false;

        try {
            const target = GLib.file_read_link(GLib.build_filenamev(['/sys/class/backlight', device]));
            if (/ddcci|\/i2c-\d+\//.test(target)) return false;
        } catch (_e) {
            // Not a symlink or unreadable: judge by the name alone
        }
        return true;
    }

    /* GNOME Shell 49+ owns the brightness state (Main.brightnessManager) and, on
       51, saves one level per monitor and re-applies it on every monitors-changed
       (hotplug, resume). Writing the backlight with brightnessctl bypasses that
       state, so a level the Shell captured while the curtain had the panel at 0
       gets re-applied later as the minimum (about 1%). After restoring, correct
       the Shell only in that stuck-near-zero case. Writing the Shell's scale on
       every restore changes the backlight slightly (its scale does not map 1:1
       to the raw value), and the drift builds up with each curtain toggle.
       Guarded..
    */
    _syncShellBrightness(value, device) {
        const scale = Main.brightnessManager?.globalScale;
        if (!scale || typeof value !== 'string') return;

        try {
            let fraction;
            if (value.endsWith('%')) {
                fraction = parseInt(value, 10) / 100;
            } else {
                const max = this._readMaxBrightness(device);
                if (!max) return;
                fraction = parseInt(value, 10) / max;
            }
            if (!Number.isFinite(fraction)) return;

            // Only fix a Shell level stuck near zero while the real level is clearly higher
            if (scale.value <= MIN_USABLE_BRIGHTNESS_FRACTION &&
                fraction > MIN_USABLE_BRIGHTNESS_FRACTION)
                scale.value = Math.min(1, fraction);
        } catch (e) {
            console.warn(`ScreenCurtain: Could not sync Shell brightness: ${e.message}`);
        }
    }

    /* Restore hardware brightness back to original pre-curtain levels across all saved backlight devices
       keepSaved: send the restore but keep the saved originals (in memory and on
       disk). Used around suspend, where the async restore may not finish before
       the machine sleeps, so the originals must survive until after resume.
    */
    _restoreBrightness({ keepSaved = false } = {}) {
        const generation = ++this._brightnessGeneration;
        if (!this._ensureBrightnessCtl() || this._savedBrightnessMap.size === 0) return;

        try {
            for (const [device, savedValue] of this._savedBrightnessMap.entries()) {
                const targetDevice = device === '__default__' ? null : device;
                this._runBrightnessctl(savedValue, targetDevice, generation);
            }

            // The Shell's scale is global, so sync it from one device: the
            // internal panel if there is one, otherwise the first saved device
            const entries = [...this._savedBrightnessMap.entries()];
            const shellEntry = entries.find(([device]) => this._isInternalBacklight(device)) ?? entries[0];
            if (shellEntry)
                this._syncShellBrightness(shellEntry[1], shellEntry[0]);
            if (!keepSaved) {
                this._savedBrightnessMap.clear();
                // Values are restored, so drop the on-disk copy too
                this._persistSavedBrightness();
            }
        } catch (e) {
            console.error(`ScreenCurtain: Failed to restore brightness: ${e.message}`);
        }
    }

    // Subscribe to systemd sleep/resume signals to manage hardware states cleanly
    _setupSleepListener() {
        try {
            this._sleepSignalId = this._dbusConnection.signal_subscribe(
                'org.freedesktop.login1',
                'org.freedesktop.login1.Manager',
                'PrepareForSleep',
                '/org/freedesktop/login1',
                null,
                Gio.DBusSignalFlags.NONE,
                (_connection, _senderName, _objectPath, _interfaceName, _signalName, parameters) => {
                    let [sleeping] = parameters.deep_unpack();

                    if (sleeping) {
                        // Best effort only: the async restore may not finish before
                        // the system sleeps, so keep the saved originals for resume.
                        this._restoreBrightness({ keepSaved: true });
                        this._clearCurtainLayers();
                    } else {
                        this._onResume();
                    }
                }
            );
        } catch (e) {
            console.error(`ScreenCurtain: Failed to connect to sleep signal: ${e.message}`);
        }
    }

    // After resume the backlight may be at 0 or at a stray low value, because
    // the restore at suspend time may not have completed.
    _onResume() {
        if (this._resumeRestoreTimeoutId) {
            GLib.source_remove(this._resumeRestoreTimeoutId);
            this._resumeRestoreTimeoutId = 0;
        }

        if (this._isShieldUp() || !this._isCurtainWanted()) {
            /* The lock/auth screen (or the normal desktop) must be visible, and
               no shield signal will fire to fix the brightness, so restore now.
               Keep the originals for a moment in case the system adjusts the
               backlight again right after waking, then do the final restore.
            */
            this._restoreBrightness({ keepSaved: true });
            this._resumeRestoreTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
                this._resumeRestoreTimeoutId = 0;
                if (this._settings && (this._isShieldUp() || !this._isCurtainWanted()))
                    this._restoreBrightness();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }

        /* Unlocked and wanted: redraw (with a retry) because monitors may not be
           back yet. Saved originals are still in the map, so the curtain will not
           mistake a low post-resume value for the user's real brightness. */
        this._scheduleSync();
    }

    // Toggle active status of curtain, updating settings, hardware brightness, and voice feedback
    _setCurtainState(active) {
        const persistedActive = this._settings ? this._settings.get_boolean('curtain-active') : this._curtainActive;
        if (this._curtainActive === active && persistedActive === active) return;

        if (this._settings && persistedActive !== active) {
            this._syncingSetting = true;
            try {
                this._settings.set_boolean('curtain-active', active);
            } finally {
                this._syncingSetting = false;
            }
        }

        if (active) {
            // Reset user-forced mouse preference to default (hidden/inhibited) when turning curtain on
            this._userForcedMouseVisible = false;
            if (!this._isShieldUp()) {
                this._drawCurtainLayers();
                this._setBrightnessToZero();
            }
            this._speakFeedback(_('Screen curtain on'));
        } else {
            // Guarantee mouse is always visible when turning the curtain off
            this._userForcedMouseVisible = false;
            this._restoreBrightness();
            this._clearCurtainLayers();
            this._speakFeedback(_('Screen curtain off'));
        }
    }

    // GNOME 51 (mutter 51) removed Clutter.get_default_backend(). Use the stage's
    // Clutter.Context backend when available and fall back for GNOME 50 and older.
    _getDefaultSeat() {
        const backend = global.stage?.context?.get_backend
            ? global.stage.context.get_backend()
            : Clutter.get_default_backend?.();
        const seat = backend?.get_default_seat?.() ?? null;
        // Callers already skip a null seat; log once so a silent failure is visible
        if (!seat && !this._missingSeatLogged) {
            console.warn('ScreenCurtain: could not get the default seat; unfocus inhibition skipped');
            this._missingSeatLogged = true;
        }
        return seat;
    }

    // Manages the actual inhibition state based on whether the curtain is active 
    // and whether the user explicitly forced mouse visibility via shortcut, using Soft Brightness + seat/cursor inhibition pattern.
    _updateMouseInhibitionState() {
        if (!this._cursorTracker || !this._settings) return;

        // If pointer inhibition is disabled in preferences, clear any active cloning/inhibition and return early
        const pointerInhibitionEnabled = this._settings.get_boolean('pointer-inhibition');
        const seat = this._getDefaultSeat();

        if (!pointerInhibitionEnabled) {
            this._disableCloningMouse();
            if (seat && this._cursorUnfocusInhibited) {
                seat.uninhibit_unfocus();
                this._cursorUnfocusInhibited = false;
            }
            if (this._cursorHidden) {
                this._cursorHidden = false;
                this._cursorTracker.uninhibit_cursor_visibility();
            }
            global.stage.queue_redraw();
            return;
        }

        const shouldInhibit = this._curtainActive && !this._userForcedMouseVisible;

        if (shouldInhibit) {
            if (seat && !this._cursorUnfocusInhibited) {
                seat.inhibit_unfocus();
                this._cursorUnfocusInhibited = true;
            }
            if (!this._cursorHidden) {
                this._cursorHidden = true;
                this._cursorTracker.inhibit_cursor_visibility();
            }
            this._disableCloningMouse();
        } else {
            if (seat && this._cursorUnfocusInhibited) {
                seat.uninhibit_unfocus();
                this._cursorUnfocusInhibited = false;
            }
            // Uninhibit cursor visibility so toggling the mouse visible works properly
            if (this._cursorHidden) {
                this._cursorHidden = false;
                this._cursorTracker.uninhibit_cursor_visibility();
            }

            // Enable mouse cloning if the curtain is active and user forced mouse visible
            if (this._curtainActive && this._userForcedMouseVisible) {
                this._enableCloningMouse();
            } else {
                this._disableCloningMouse();
            }
        }

        if (typeof this._cursorTracker.queue_image_update === 'function') {
            this._cursorTracker.queue_image_update();
        }
        global.stage.queue_redraw();
    }

    _enableCloningMouse() {
        if (this._cursorWatch !== null || !this._actorGroup) return;
        
        this._cursorSprite = new Clutter.Actor({ request_mode: Clutter.RequestMode.CONTENT_SIZE });
        this._cursorSprite.content = new MouseSpriteContent();

        this._cursorActor = new Clutter.Actor();
        this._cursorActor.add_child(this._cursorSprite);
        this._cursorWatcher = new CursorTrackerPointerWatcher(this._cursorTracker);

        this._actorGroup.add_child(this._cursorActor);
        this._cursorChangedConnection = this._cursorTracker.connect(
            'cursor-changed', this._updateMouseSprite.bind(this));
        this._cursorVisibilityChangedConnection = this._cursorTracker.connect(
            'visibility-changed', this._updateMouseSprite.bind(this));
        this._cursorWatch = this._cursorWatcher.addWatch(this._updateMousePosition.bind(this));

        this._updateMouseSprite();
        this._updateMousePosition();
        this._restackOverlays();
    }

    _disableCloningMouse() {
        if (this._cursorWatch !== null) {
            this._cursorWatch.remove();
            this._cursorWatch = null;

            if (this._cursorChangedConnection && this._cursorTracker) {
                this._cursorTracker.disconnect(this._cursorChangedConnection);
                this._cursorChangedConnection = null;
            }

            if (this._cursorVisibilityChangedConnection && this._cursorTracker) {
                this._cursorTracker.disconnect(this._cursorVisibilityChangedConnection);
                this._cursorVisibilityChangedConnection = null;
            }

            if (this._cursorActor && this._actorGroup) {
                this._actorGroup.remove_child(this._cursorActor);
            }
        }

        if (this._cursorSprite) {
            this._cursorSprite.destroy();
            this._cursorSprite = null;
        }

        if (this._cursorActor) {
            this._cursorActor.destroy();
            this._cursorActor = null;
        }

        this._cursorWatcher = null;
    }

    _updateMousePosition() {
        if (!this._cursorActor) return;
        const [x, y] = global.get_pointer();
        this._cursorActor.set_position(x, y);
    }

    _updateMouseSprite() {
        if (!this._cursorSprite || !this._cursorTracker) return;
        const sprite = this._cursorTracker.get_sprite();
        if (sprite) {
            this._cursorSprite.content.texture = sprite;
            this._cursorSprite.show();
        } else {
            this._cursorSprite.hide();
        }

        const [xHot, yHot] = this._cursorTracker.get_hot();
        this._cursorSprite.set({
            translation_x: -xHot,
            translation_y: -yHot,
        });
    }

    // Instantiate screen blackout layers across all monitors and update mouse inhibition state
    _drawCurtainLayers() {
        this._clearCurtainLayers();

        if (!this._actorGroup || Main.layoutManager.monitors.length === 0 || this._isShieldUp()) return;

        this._curtainActive = true;

        this._applyUnredirectInhibition(true);

        // Set reactive: false so mouse clicks and hover events pass straight through to underlying windows
        for (let monitor of Main.layoutManager.monitors) {
            const overlay = new St.Widget({
                name: 'ScreenCurtainLayer',
                style: 'background-color: #000000;',
                reactive: false,
                x: monitor.x,
                y: monitor.y,
                width: monitor.width,
                height: monitor.height
            });

            this._actorGroup.add_child(overlay);
            this._overlays.push(overlay);
        }

        this._scheduleRestack();

        // Update mouse cursor visibility according to current rules
        this._updateMouseInhibitionState();
    }

    // Clean up blackout actors and un-inhibit the mouse cursor (always visible when curtain is off)
    _clearCurtainLayers() {
        // Skip work if no curtain state, overlays, cursor inhibition, or unredirect inhibition is active
        if (
            !this._curtainActive &&
            this._overlays.length === 0 &&
            !this._cursorHidden &&
            !this._cursorUnfocusInhibited &&
            !this._unredirectInhibited &&
            !this._cursorActor
        ) {
            return;
        }

        this._applyUnredirectInhibition(false);

        this._disableCloningMouse();

        if (this._actorGroup) {
            this._overlays.forEach(overlay => {
                if (overlay) {
                    this._actorGroup.remove_child(overlay);
                    overlay.destroy();
                }
            });
        }
        this._overlays = [];
        this._curtainActive = false;

        const seat = this._getDefaultSeat();

        if (seat && this._cursorUnfocusInhibited) {
            seat.uninhibit_unfocus();
            this._cursorUnfocusInhibited = false;
        }

        if (this._cursorHidden) {
            this._cursorHidden = false;
            if (this._cursorTracker) {
                this._cursorTracker.uninhibit_cursor_visibility();
            }
        }

        if (this._cursorTracker?.queue_image_update) {
            this._cursorTracker.queue_image_update();
        }
        global.stage.queue_redraw();
    }

    // Call Speech Dispatcher (`spd-say`) to announce curtain state transitions
    _speakFeedback(message) {
        if (!this._settings) return;
        // spd-say accepts -100..100; clamp so an out-of-range setting cannot break speech
        const rate = Math.max(-100, Math.min(100, this._settings.get_int('speech-rate'))).toString();
        const argv = ['spd-say', '-P', 'notification', '-r', rate, '--', message];

        try {
            let proc = new Gio.Subprocess({
                argv: argv,
                flags: Gio.SubprocessFlags.NONE
            });
            proc.init(null);
            proc.wait_async(this._cancellable, (p, res) => {
                try {
                    p.wait_finish(res);
                } catch (e) {
                    // Cancellation during disable() is expected; report anything else
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                        console.error(`ScreenCurtain: spd-say wait failed: ${e.message}`);
                    }
                }
            });
        } catch (e) {
            console.error(`ScreenCurtain: Failed to call Speech Dispatcher: ${e.message}`);
        }
    }
}
