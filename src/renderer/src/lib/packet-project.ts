import { createContext } from 'react'
import type { Project } from '../../../shared/project'

/**
 * The open project, as every packet needs it (#117): its name, where its panes are
 * pointed, and the panes themselves. Null with nothing open, and then there is nothing to
 * copy.
 */
export const PacketProject = createContext<Project | null>(null)
