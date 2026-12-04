import { describe, expect, it } from 'vitest'
import { defaultShotPath, isInside, isShotMax, pathSegment, shotTimestamp } from './shot'

const AT = new Date('2026-12-04T10:15:30.123Z')

describe('the default shot path', () => {
  it('is $TMPDIR/breakpoint/<project>/<timestamp>-<pane|all>.png', () => {
    expect(defaultShotPath('/tmp', 'shop', 'all', AT)).toBe(
      '/tmp/breakpoint/shop/2026-12-04T10-15-30-123Z-all.png'
    )
    expect(defaultShotPath('/tmp', 'shop', 'p1', AT)).toBe(
      '/tmp/breakpoint/shop/2026-12-04T10-15-30-123Z-p1.png'
    )
  })

  it('keeps a project name from leaving its directory', () => {
    expect(defaultShotPath('/tmp', '../../etc', 'all', AT)).toBe(
      '/tmp/breakpoint/etc/2026-12-04T10-15-30-123Z-all.png'
    )
    expect(pathSegment('localhost:3000', 'x')).toBe('localhost-3000')
    expect(pathSegment('..', 'project')).toBe('project')
    expect(pathSegment('', 'project')).toBe('project')
  })

  it('stamps the time with nothing a file system refuses', () => {
    expect(shotTimestamp(AT)).toMatch(/^[0-9TZ-]+$/)
  })
})

describe('isInside', () => {
  it('is true of the directory and anything beneath it, and nothing else', () => {
    expect(isInside('/repo', '/repo')).toBe(true)
    expect(isInside('/repo', '/repo/tmp/a.png')).toBe(true)
    expect(isInside('/repo', '/repository/a.png')).toBe(false)
    expect(isInside('/repo', '/tmp/a.png')).toBe(false)
  })
})

describe('isShotMax', () => {
  it('takes whole px from 320 to 16384', () => {
    expect(isShotMax(1280)).toBe(true)
    expect(isShotMax(320)).toBe(true)
    expect(isShotMax(319)).toBe(false)
    expect(isShotMax(16385)).toBe(false)
    expect(isShotMax(1280.5)).toBe(false)
    expect(isShotMax('1280')).toBe(false)
  })
})
