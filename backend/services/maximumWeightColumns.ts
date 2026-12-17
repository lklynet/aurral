function adjustHungarianPotentials(params: {
  columnCount: number;
  smallest: number;
  rowPotential: number[];
  columnPotential: number[];
  rowForColumn: number[];
  distance: number[];
  visited: boolean[];
}) {
  const { columnCount, smallest, rowPotential, columnPotential, rowForColumn, distance, visited } =
    params;
  for (let candidate = 0; candidate <= columnCount; candidate += 1) {
    if (visited[candidate]) {
      const visitedRow = rowForColumn[candidate] ?? 0;
      rowPotential[visitedRow] = (rowPotential[visitedRow] ?? 0) + smallest;
      columnPotential[candidate] = (columnPotential[candidate] ?? 0) - smallest;
    } else {
      distance[candidate] = (distance[candidate] ?? Infinity) - smallest;
    }
  }
}

function relaxHungarianRow(params: {
  column: number;
  columnCount: number;
  weights: number[][];
  rowPotential: number[];
  columnPotential: number[];
  rowForColumn: number[];
  previousColumn: number[];
  distance: number[];
  visited: boolean[];
}) {
  const {
    column,
    columnCount,
    weights,
    rowPotential,
    columnPotential,
    rowForColumn,
    previousColumn,
    distance,
    visited,
  } = params;
  visited[column] = true;
  const currentRow = rowForColumn[column] ?? 0;
  const currentWeights = weights[currentRow - 1] ?? [];
  let nextColumn = 0;
  let smallest = Infinity;
  for (let candidate = 1; candidate <= columnCount; candidate += 1) {
    if (visited[candidate]) continue;
    const reducedCost =
      -(currentWeights[candidate - 1] ?? 0) -
      (rowPotential[currentRow] ?? 0) -
      (columnPotential[candidate] ?? 0);
    const known = distance[candidate] ?? Infinity;
    if (reducedCost < known) {
      distance[candidate] = reducedCost;
      previousColumn[candidate] = column;
    }
    const reached = Math.min(known, reducedCost);
    if (reached < smallest) {
      smallest = reached;
      nextColumn = candidate;
    }
  }
  adjustHungarianPotentials({
    columnCount,
    smallest,
    rowPotential,
    columnPotential,
    rowForColumn,
    distance,
    visited,
  });
  return nextColumn;
}

export function maximumWeightColumns(weights: number[][]) {
  const rowCount = weights.length;
  const columnCount = weights[0]?.length || 0;
  const rowPotential = new Array<number>(rowCount + 1).fill(0);
  const columnPotential = new Array<number>(columnCount + 1).fill(0);
  const rowForColumn = new Array<number>(columnCount + 1).fill(0);
  const previousColumn = new Array<number>(columnCount + 1).fill(0);
  for (let row = 1; row <= rowCount; row += 1) {
    rowForColumn[0] = row;
    let column = 0;
    const distance = new Array<number>(columnCount + 1).fill(Infinity);
    const visited = new Array<boolean>(columnCount + 1).fill(false);
    do {
      column = relaxHungarianRow({
        column,
        columnCount,
        weights,
        rowPotential,
        columnPotential,
        rowForColumn,
        previousColumn,
        distance,
        visited,
      });
    } while (rowForColumn[column] !== 0);
    do {
      const nextColumn = previousColumn[column] ?? 0;
      rowForColumn[column] = rowForColumn[nextColumn] ?? 0;
      column = nextColumn;
    } while (column !== 0);
  }
  const columns = new Array<number>(rowCount).fill(-1);
  for (let column = 1; column <= columnCount; column += 1) {
    const row = rowForColumn[column];
    if (row) columns[row - 1] = column - 1;
  }
  return columns;
}
