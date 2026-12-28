// Handler for `vapecode openhop doctor [--live] [--json]`.
import { formatOpenHopDoctorReport, runOpenHopDoctor } from '../../services/openhop/doctor.js'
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
