// Replaces the data part of Dashboard/dash_back.php
import { Router } from 'express';
import { one, query, accessCondition } from '../db.js';

const router = Router();

// GET /api/dashboard
router.get('/', async (req, res) => {
  const me = [req.accountId];

  const [active, rooms, projects, tasks] = await Promise.all([
    one(
      `SELECT COUNT(*) AS total
       FROM project p
       LEFT JOIN client c ON p."Client_ID" = c."Client_ID"
       WHERE p."ProjectStatus" = 'In Progress' AND ${accessCondition()}`,
      me,
    ),
    one(
      `SELECT COUNT(*) AS total
       FROM room r
       JOIN project p ON r."Project_ID" = p."Project_ID"
       LEFT JOIN client c ON p."Client_ID" = c."Client_ID"
       WHERE ${accessCondition()}`,
      me,
    ),
    query(
      `SELECT p."Project_ID", p."LocationAddress", p."StartDate", p."EndDate",
              p."ProjectTotalCost", p."ProjectStatus"
       FROM project p
       LEFT JOIN client c ON p."Client_ID" = c."Client_ID"
       WHERE ${accessCondition()}
       ORDER BY p."StartDate" DESC`,
      me,
    ),
    query(
      `SELECT t."Task_ID", t."TaskName", t."PriorityLabel", r."RoomName"
       FROM task t
       JOIN milestone m ON t."Milestone_ID" = m."Milestone_ID"
       LEFT JOIN room r ON t."Room_ID" = r."Room_ID"
       JOIN project p ON m."Project_ID" = p."Project_ID"
       LEFT JOIN client c ON p."Client_ID" = c."Client_ID"
       WHERE t."TaskStatus" <> 'Completed' AND ${accessCondition()}
       ORDER BY CASE WHEN t."PriorityLabel" = 'High' THEN 1
                     WHEN t."PriorityLabel" = 'Medium' THEN 2
                     ELSE 3 END,
                t."DueDate" ASC`,
      me,
    ),
  ]);

  res.json({
    activeProjectsCount: active?.total ?? 0,
    monitoredRoomsCount: rooms?.total ?? 0,
    projects,
    tasks,
  });
});

export default router;
