// Servers build big pictures, like a map captcha, from a wall of framed maps. This puts them in place
// as one picture in Launch. The maps themselves always show there; this only arranges the wall.
// shortcut: ignores a frame's rotation, the captcha walls seen so far are upright.

// For each direction a frame can face: its axis along the wall, which way a viewer's right is, and the wall's depth axis.
const WALL_AXES = { 2: ['x', -1, 'z'], 3: ['x', 1, 'z'], 4: ['z', 1, 'x'], 5: ['z', -1, 'x'] }

// The biggest wall of framed maps whose pictures arrived: { columns, rows, tiles: [{ id, column, row }] }, or null.
function mapWall (frames, maps) {
  const walls = new Map()
  for (const frame of frames.values()) {
    const axes = WALL_AXES[frame.direction]
    if (!axes || !maps.has(frame.mapId)) continue
    const key = `${frame.direction} ${Math.floor(frame[axes[2]])}`
    if (!walls.has(key)) walls.set(key, [])
    walls.get(key).push(frame)
  }
  const wall = [...walls.values()].sort((a, b) => b.length - a.length)[0]
  if (!wall) return null
  const [axis, sign] = WALL_AXES[wall[0].direction]
  const column = frame => sign * Math.floor(frame[axis])
  const row = frame => -Math.floor(frame.y)
  const left = Math.min(...wall.map(column))
  const top = Math.min(...wall.map(row))
  return {
    columns: Math.max(...wall.map(column)) - left + 1,
    rows: Math.max(...wall.map(row)) - top + 1,
    tiles: wall.map(frame => ({ id: frame.mapId, column: column(frame) - left, row: row(frame) - top }))
  }
}

module.exports = {
  description: 'Joins framed maps into one picture as they hang on the wall, so a map captcha can be read in Launch',
  defaultTargets: { all: true },
  mapWall,
  onJoin (ctx) {
    ctx.every(1000, () => {
      const wall = mapWall(ctx.frames(), ctx.maps())
      ctx.panel('wall', wall && { title: 'Wall of maps', wall })
    })
  }
}
