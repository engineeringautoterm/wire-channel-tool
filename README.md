# Wire channel tool

Browser tool that cuts smooth, print-ready wire channels through STL/3MF parts.

- Open a STEP (or IGES), STL or 3MF (or drop it on the view). Set print orientation first: "Pick bed face" (click the face that sits on the bed) or "Suggest flat face" (cycles through the biggest flat faces). Teardrop tips always point up (+Z).
- **New channel** → click the entry point on the surface, then the exit point.
- Click a route point to select it and drag the arrows. End points snap back to the surface.
- **Add waypoint** splits the longest stretch. Delete/Backspace removes the selected waypoint. Ctrl+Z / Ctrl+Shift+Z undo/redo.
- Colours: green = wall OK, amber = under 2× min wall, red = too thin or breaking out. Grey = the flared ends.
- **Cut channels** subtracts all channels (manifold-3d). Export the part as STL/3MF, or the tubes alone for Fusion.
- Save project writes a JSON with channels and part orientation. Open the same part first, then the project.

## Develop
npm install
npm run dev      # local dev server
npm run build    # static site in dist/

## Deploy on Netlify
Build command `npm run build`, publish directory `dist` (already in netlify.toml).
