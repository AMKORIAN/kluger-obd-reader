# Kluger OBD Reader

A GitHub Pages web app for an iPhone and a Vgate iCar Pro 2S BLE OBD-II adapter. It is configured for a 2006 Australian Toyota Kluger with the 3.3L V6, and reads standard OBD-II data locally in the browser.

## What it reads

- Every Mode 01 PID the engine ECU advertises as supported, including raw responses for PIDs this app does not yet decode.
- Stored, pending, and permanent OBD-II trouble codes.
- Clear standard engine/emissions codes with a stationary-speed check and confirmation. This erases freeze-frame data and resets readiness monitors; permanent codes may remain until the ECU confirms the fault is fixed.
- VIN and other Mode 09 vehicle information when the ECU provides it.
- Readiness status and raw Mode 06 monitor responses.

This is not a Toyota all-system scanner. Standard OBD-II normally exposes emissions-related powertrain information. ABS, SRS/airbag, body, transmission-specific and other Toyota modules need verified Toyota ECU definitions and may need a different interface. No Toyota-specific definitions are included.

The app does not alter ECU configuration or trigger actuators. Its Clear codes action sends standard OBD-II Mode 04 only after the ECU reports both 0 km/h and 0 rpm, then asks for explicit confirmation. This clears emissions-related diagnostic information and resets readiness monitors; permanent codes may remain until the ECU confirms the issue is fixed. The original DDT4All desktop project is not included in this app.

## Publish on GitHub Pages

1. Create a GitHub repository named kluger-obd-reader.
2. Upload the contents of this folder to the repository root.
3. In the repository, open Settings → Pages.
4. Under Build and deployment, choose Deploy from a branch, select main and / (root), then save.
5. Open the Pages URL shown by GitHub in the iOS app Bluefy – Web BLE Browser. Standard Safari on iPhone does not expose Web Bluetooth.
6. Plug the adapter into the vehicle, switch the ignition on, open the page in Bluefy, tap Connect, and choose IOS-Vlink (or the adapter name shown).

The adapter uses BLE, and iOS connection is made inside the app/browser rather than by pairing it in iPhone Settings. The app only requests common BLE serial service IDs and does not transmit data to a server.

## Limits and safety

The number of modules and values returned depends on the vehicle, ECU, adapter, and installed software. “All supported PIDs” means the standard Mode 01 PIDs reported by the responding OBD ECU, not every value stored in every car module.

Use the reader while parked. Clear codes is a consequential action; read and save any codes and freeze-frame information before clearing. The app does not provide a substitute for Toyota Techstream or a workshop scan tool.

## Development

The app is static HTML, CSS, and JavaScript; GitHub Pages serves it over HTTPS. Web Bluetooth support on iPhone requires Bluefy (or another iOS browser that implements Web Bluetooth). BLE serial services can vary between adapter revisions, so hardware testing is still needed.

