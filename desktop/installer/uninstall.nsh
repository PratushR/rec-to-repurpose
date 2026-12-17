; "Start with the computer" is an entry of our own in Windows' list. It goes with the app; recordings and settings stay.
; An update runs this too, to clear the old version away. The entry has to outlive that.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.contentforcoach.rec-to-repurpose"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "com.contentforcoach.rec-to-repurpose"
  ${endIf}
!macroend
