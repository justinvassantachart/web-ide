import type { WorkspaceFiles } from 'web-ide'

/**
 * Long file names and a deep folder chain, for the browser tests that cover
 * sideways scrolling in the Explorer and the editor tab strip.
 */
const paths = [
  '/workspace/main.py',
  '/workspace/a_really_long_module_name_for_priority_queue_heap_implementation.py',
  '/workspace/assignment3_recursion_problems_starter_code.py',
  '/workspace/notes.txt',
  '/workspace/src/collections/hashing/linear_probing_hash_table_with_tombstones.py',
  '/workspace/src/collections/hashing/robin_hood/internal/detail/deeply/nested/folder/leaf_node_file.py',
  '/workspace/src/collections/trees/red_black_tree_rotations_and_recoloring.py',
  '/workspace/src/graphs/dijkstra_shortest_paths.py',
  '/workspace/src/graphs/kruskal_minimum_spanning_tree.py',
  '/workspace/tests/test_linear_probing_hash_table_with_tombstones.py',
  '/workspace/tests/test_robin_hood_hash_table.py',
  '/workspace/util.py',
]

export const overflowWorkspaceFiles: WorkspaceFiles = Object.fromEntries(
  paths.map((path) => [path, `# ${path.slice('/workspace/'.length)}\n`]),
)
