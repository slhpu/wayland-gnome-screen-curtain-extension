# Wayland Screen Curtain for Accessibility and Privacy

A GNOME Shell extension built for Gnome Wayland compositors that creates a pure black screen blackout overlay, dims compatible hardware backlights while the screen curtain is active using brightnessctl, suppresses mouse cursor visibility, and delivers Speech Dispatcher audio feedback.

## Prerequisites:

- Gnome Wayland session, this has only been tested for gnome 50 and 51, but may also work on earlier gnome wayland sessions if you change the metadata.json file to accommodate the version.

- Gnome Extension Manager, you will need the extension manager installed to access the preferences window.
  Follow the installation instructions to install it on your system.

- This extension utilizes brightnessctl to dim compatible hardware backlights while the screen curtain is active, generally this will work for laptops and some external monitors. 

  Please ensure brightnessctl is installed via your system package manager if you want this feature, you will find steps in the installation instructions. 

  This is not a hard requirement, the extension will check your system to see if brightnessctl is installed and if it is not that code will not execute.

  Depending on your system and hardware backlight device brighnessctl may not have the permissions to run from within the extension even if it is installed. You can check this after installing the extension   by following the installation instructions.

## Features:

- Customizable keyboard shortcuts in preferences to toggle the screen curtain and check the screen curtain state.

  By default these are:

  Toggle screen curtain; `Ctrl + Alt + M`

  Check screen curtain status; `Ctrl + Super + M`

- Customizable keyboard shortcut in preferences to toggle mouse inhibition while the curtain is active.

  By default this is: `Ctrl + Alt + U`

- Toggle switch in preferences to disable or enable mouse inhibition entirely for mouse tracking and flat review if you ever run into any issues.

- Customizable voice rate slider in preferences to change the voice rate.

- Pure black curtain overlays mapped across all active monitors.

- Hardware backlight dimming via brightnessctl integration. This is mainly for laptop use, as most external monitors will not expose a backlight to brightnessctl.

- Toggle switch in preferences to turn off backlight dimming if it causes any issues, useful in multi monitor setups and desktop configurations.

- Wayland unredirect inhibition to prevent fullscreen windows from bypassing the compositor layer.

- Automatic sleep, suspend, and lock screen state safety handling.

- Speech Dispatcher audio feedback for curtain state changes.

- gettext locale language support for the following languages, although no guarantees on the translations:
    
    - Spanish
      
    - Italian
      
    - French
      
    - Russian
      
    - German
      
    - Brazilian Portuguese
      
    - Simplified Chinese
      
    - Polish
      
    - Swedish
      
    - Hindi
      
    - Arabic
      
## Installation:

First install the Gnome Extension Manager

On fedora 44/45 via flatpak

```
flatpak remote-add --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
```

You can then search the software store for the gnome extension manager or run

```
flatpak install flathub com.mattjakeman.ExtensionManager
```

On Ubuntu 26.04 run

```
sudo apt update && sudo apt install gnome-shell-extension-manager
```

Install brightnessctl if you want backlight dimming:

On fedora:

```
sudo dnf install brightnessctl
``` 

On ubuntu:

```
sudo apt update && sudo apt install brightnessctl
``` 

Next, clone or download this repository into your local GNOME extensions directory:

To run the below command, ensure git is installed first.

On fedora.

```
sudo dnf innstall git
``` 

On Ubuntu.

```
sudo apt update && sudo apt install git
``` 

Now clone the repository.

```
git clone https://github.com/slhpu/wayland-gnome-screen-curtain-extension.git ~/.local/share/gnome-shell/extensions/screen-curtain@accessibility.local
```

Restart GNOME Shell or log out and back in.

Enable the extension using Extension Manager or via terminal: 

```
gnome-extensions enable screen-curtain@accessibility.local
```

**Brightnessctl backlight permissions**

Hardware Backlight & `brightnessctl` Permissions. 
This extension checks whether `brightnessctl` is available on your system. If `brightnessctl` is not installed, the extension skips hardware backlight control automatically and runs without backlight errors. If `brightnessctl` is installed, permissions on your display backlight device may vary by distribution and driver (more common on Ubuntu than on Fedora. 

1. Check for `brightnessctl` Errors With the extension enabled, monitor GNOME Shell logs while toggling the screen curtain:

```
journalctl /usr/bin/gnome-shell -f | grep -i ScreenCurtain
``` 

If you see permission errors such as:

```
ScreenCurtain: brightnessctl set 0 (amdgpu_bl1) failed (exit 1): Can't modify brightness: Permission denied
``` 

You can either configure permissions as shown below or toggle off backlight dimming in the preferences or uninstall brightnessctl if you prefer not to manage hardware backlight permissions.

2. Example Fix for Ubuntu 26.04.1 Backlight Permissions

Inspect existing backlight permissions and group ownership:

```
ls -l /sys/class/backlight/*/brightness
``` 

Create a udev rule covering backlight devices with uaccess and the video group:

```
echo 'ACTION=="add", SUBSYSTEM=="backlight", KERNEL=="*", TAG+="uaccess", GROUP="video", MODE="0660"' | sudo tee /etc/udev/rules.d/90-backlight-screen-curtain.rules
``` 

Reload and re-trigger the udev rules:

```
sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=backlight
``` 

Add your user account to the video group:

```
sudo usermod -aG video $USER
``` 

Log out and log back in (or reboot) so session and group permissions take effect, this may require a full restart as it does on my usb installation but I believe a log out is usually enough.

**Note: If you install brightnessctl while the extension is already running, you will need to disable and re-enable the extension to get backlight dimming working.**

**This is similar if you have a specialized dock or external monitor with a brightnessctl compatible backlight.** 

If it is plugged in on boot, the extension should pick it up, but if you hot-plug it without another compatible backlight available when the extension started, you will need to disable and re-enable the extension to get hardware dimming. If there was a compatible backlight available when the extension started then all you should need to do on hot plug is toggle the screen curtain, as your driver may load into `/sys/class/backlight` slower than it takes the extension to draw a curtain layer.

## Update and Fresh Install

To update the extension use the following command:

```
git -C ~/.local/share/gnome-shell/extensions/screen-curtain@accessibility.local pull
```

To do a fresh install follow these steps:

- Make a backup of the extension just in case:

  ```
  mkdir -p ~/Extensions/
  ```

  ```
  cp -r ~/.local/share/gnome-shell/extensions/screen-curtain@accessibility.local ~/Extensions/
  ```

- Delete the original extension folder:

  ```
  rm -rf ~/.local/share/gnome-shell/extensions/screen-curtain@accessibility.local
  ```

- Remove dconf settings:

  ```
  dconf reset -f /org/gnome/shell/extensionn/screen-curtain/
  ```

- Re-clone the extension:

  ```
  git clone https://github.com/slhpu/wayland-gnome-screen-curtain-extension.git ~/.local/share/gnome-shell/extensions/screen-curtain@accessibility.local
  ```

## Helpful Wayland Orca tips:

1. Orca does not work perfectly in Wayland yet, so it's useful to have a reset script tied to a keyboard shortcut, I use the below script, which you can copy and save, then give it execute permissions:

```
#!/bin/bash
pkill -9 -u "$USER" -x orca
pkill -9 -u "$USER" -f 'speech-dispatcher'
pkill -9 -u "$USER" -x 'sd_.*'
sleep 1
speech-dispatcher --spawn
sleep 1
# spd-say -r 60 "speech reset" >/dev/null 2>&1
setsid orca >/dev/null 2>&1 &
```

Save this script somewhere useful like a Scripts folder in your home directory, navigate to that directory and run.

```
chmod +x name-of-script.sh
```

Go to settings > Keyboard > Keyboard Shortcuts > Custom Keyboard Shortcuts

Add a new shortcut and call it what you want, in the command field enter the full path to the script e.g. /home/YOUR_USER_NAME/Scripts/name-of-script.sh

Choose a keyboard shortcut and press add.

2. Flat review copy: Flat review copy commands won't work, but you can use the Show flat review contents option instead, which will bring up a window of the flat review contents as text that you can copy.

Go to Orca settings > Commands > Flat Review > Show Flat Review Contents and set a shortcut for it.

## License 

This project is licensed under the GNU General Public License v3.0.								

## About 

This extension was built using the help of AI tools, but has been checked and edited by the author.

I will not be updating this extension regularly except for my own personal use as I do not have the time or expertise to commit to professional level extension maintenance.
If you would like to fork this extension and package it for download in the gnome extension manager then please feel free to do so with my thanks.
