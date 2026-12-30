// Relative paths stay the same in local files, reports and checkpoint references.
export const ScreenshotRootDirectory = 'elemScreenshots';
export const IssueScreenshotDirectories = {
  Html: `${ScreenshotRootDirectory}/html`,
  Pdf: `${ScreenshotRootDirectory}/pdf`,
} as const;

export const PageCaptureRootDirectory = 'pageDOMs';
export const ReportCheckpointAssetsDirectory = 'checkpoints';
export const PageCaptureSubdirectories = {
  DesktopDom: 'desktopPageDOMs',
  MobileDom: 'mobilePageDOMs',
  DesktopScreenshot: 'desktopPageScreenshots',
  MobileScreenshot: 'mobilePageScreenshots',
  DesktopComputedStyles: 'desktopPageComputedStyles',
  MobileComputedStyles: 'mobilePageComputedStyles',
} as const;

export const ScreenshotAndPageCaptureDirectories = [
  IssueScreenshotDirectories.Html,
  ...Object.values(PageCaptureSubdirectories).map(
    folder => `${PageCaptureRootDirectory}/${folder}`,
  ),
];
