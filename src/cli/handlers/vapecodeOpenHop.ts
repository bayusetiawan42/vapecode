// Handlers for `vapecode openhop doctor [--live] [--json]` and `vapecode openhop report [--json]`.
import { formatOpenHopDoctorReport, runOpenHopDoctor } from '../../services/openhop/doctor.js'
import { collectOpenHopReport, formatOpenHopReport } from '../../services/openhop/reportBundle.js'
import { writeToStdout } from '../../utils/shell/process.js'

export async function vapecodeOpenHopDoctorHandler(
  options: { live?: boolean; json?: boolean } = {},
): Promise<void> {
  const report = await runOpenHopDoctor({ live: options.live === true })
  if (options.json) {
    writeToStdout(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    writeToStdout(formatOpenHopDoctorReport(report))
  }
  process.exit(report.ok ? 0 : 1)
}

export async function vapecodeOpenHopReportHandler(
  options: { json?: boolean } = {},
): Promise<void> {
  const bundle = await collectOpenHopReport()
  if (options.json) {
    writeToStdout(`${JSON.stringify(bundle, null, 2)}\n`)
  } else {
    writeToStdout(formatOpenHopReport(bundle))
  }
  process.exit(0)
}
