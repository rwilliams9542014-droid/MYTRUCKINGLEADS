import {authOptional} from '../middleware/authMiddleware.js'
import { Router } from "express";
import { submitContactRequest } from "../controllers/contactController.js";

const router = Router();

router.post("/", authOptional, submitContactRequest);

export default router;
