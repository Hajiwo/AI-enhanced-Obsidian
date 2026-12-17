Files here are handed to sandbox frames that call `await sandboxAsset('name.ext')` (returns an ArrayBuffer).

- `brain.bin`: human brain model, simplified from "Brain for Blender" by Anderson Winkler
  (https://brainder.org/brain-for-blender), licence CC BY-SA 3.0; this derived file is under the same licence.
  Built with `build_brain.py <folder with pial_DK_obj/ and subcortical_obj/> brain.bin 1.6`.
  Format: uint32 header length, JSON header (parts with name, side, vertex and index ranges, cortex regions),
  then uint16 positions (quantised to the header's lo/hi box, in mm, x right / y front / z up) and uint32 indices.
